// Pacing and the waiting caps at dispatch (#223): reads the sessions, the readings and what waits for a person from the store,
// and asks core (`core/forecast.ts`, `core/waitingCaps.ts`) whether one more session may start. What it decided is kept for the Usage
// tab (`KEYS.pacing`). The readings, the budgets and the sessions running are the machine's (#384, `machineStore.ts`): an idle
// project paces on the newest reading of any project, and every project's running sessions count.

import type { ProjectConfig } from "../config/types.ts";
import { estimateSession, paceCheck, sessionsThatFit } from "../core/forecast.ts";
import type { PaceDecision, PaceHold, PastSession, SessionEstimate } from "../core/forecast.ts";
import { ranBetween, sessionUse, usageRole } from "../core/usage.ts";
import type { UsageSession } from "../core/usage.ts";
import { withoutRuns } from "../core/localTokens.ts";
import type { LocalTokens } from "../core/localTokens.ts";
import { localTokensNow } from "./localUse.ts";
import { RETRIAGE_WINDOW_MS, retriageBudget } from "../core/retriage.ts";
import type { RetriageBudget } from "../core/retriage.ts";
import { countWaiting } from "../core/waitingCaps.ts";
import type { WaitingCaps } from "../core/waitingCaps.ts";
import { openDecisions } from "../core/turns.ts";
import type { Session, SessionRole, UsageSample, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { KEYS } from "../store/keys.ts";
import type { Store } from "../store/store.ts";
import type { Jobs } from "./jobs.ts";
import { DEFAULT_BUDGETS, HISTORY_EVERY_MS, HISTORY_MS as SHARED_HISTORY_MS, newestReading, STALE_MS, thinReadings } from "./machineStore.ts";
import type { Budgets, MachineStore, ProjectHistory, ProjectShare } from "./machineStore.ts";
import { readSessionResult } from "./runner.ts";
import { providerFor, providerNamed } from "./providers/index.ts";
import { parkedForPerson } from "../core/phase.ts";
import { phaseOf } from "./phase.ts";

/** How far back the sessions a role's expected use is the median of are looked for. */
const HISTORY_MS = 2 * 24 * 3600_000;
const OVER: readonly Session["status"][] = ["succeeded", "failed", "cancelled", "limit"];

/** How far back a project tells the others its sessions on a provider with a monthly allowance: a month and a day. */
const ALLOWANCE_MS = 32 * 24 * 3600_000;

/**
 * What this project tells the other projects on the machine (#384): its newest reading, its sessions running now (and
 * `pending`, a start the pace allowed that is on its way), and its sessions on a provider with a monthly allowance this last month.
 */
export function ownShare(store: Store, at: string): ProjectShare {
  const sessions = store.list<Session>("session");
  const running = sessions.filter((session) => isLive(session) && !session.chat && drawsOnWindows(session)).map((session) => ({ role: usageRole(session.role), startedAt: session.startedAt }));
  const pending = pendingStarts.get(store);
  if (pending) running.push(pending);
  const from = Date.parse(at) - ALLOWANCE_MS;
  const allowance = sessions.flatMap((session) => {
    const provider = providerNamed(session.provider);
    const spec = provider.allowance;
    if (!spec || !(Date.parse(session.startedAt) >= from)) return [];
    const used = spec.used(readSessionResult(store, session.ref.id));
    return [{ provider: provider.name, role: session.role, startedAt: session.startedAt, ...(used !== undefined ? { used } : {}) }];
  });
  const reading = store.latestUsageSample();
  return { pid: process.pid, at, ...(reading ? { reading } : {}), running, allowance };
}

/**
 * What this project tells the other projects' Usage tabs (#384): its name, and over the last `SHARED_HISTORY_MS` (38 days) its sessions'
 * times (those that draw on the windows, the ones a rise is split among) and its readings, thinned.
 */
export function ownHistory(store: Store, at: string, name: string): ProjectHistory {
  const from = Date.parse(at) - SHARED_HISTORY_MS;
  const sessions = store.list<Session>("session")
    .filter((session) => drawsOnWindows(session) && (session.finishedAt === undefined || Date.parse(session.finishedAt) >= from))
    .map((session) => ({ startedAt: session.startedAt, ...(session.finishedAt ? { finishedAt: session.finishedAt } : {}), ...(session.agentSessionId ? { agent: session.agentSessionId } : {}) }));
  return { at, name, sessions, readings: thinReadings(store.usageSamplesSince(new Date(from).toISOString()), from) };
}

/** Writes this project's history; one that cannot be written is left for the next try. */
export function historyWithMachine(store: Store, machine: MachineStore | undefined, at: string, name: string): void {
  if (!machine) return;
  try {
    machine.writeHistory(ownHistory(store, at, name));
  } catch {
    // The next interval writes it again.
  }
}

/**
 * A start the pace allowed that has not run yet, per project: told to the machine with every share written until the session is
 * in the store (`started`) or the next tick begins, so the heartbeat between them does not drop it.
 */
const pendingStarts = new WeakMap<Store, { role: SessionRole; startedAt: string }>();

/** Sets or clears this project's pending start (the next share written says it). */
export function setPending(store: Store, pending?: { role: SessionRole; startedAt: string }): void {
  if (pending) pendingStarts.set(store, pending);
  else pendingStarts.delete(store);
}

/** Writes this project's share; a store that cannot be written is left for the next try (the pace then counts what it last said). */
export function shareWithMachine(store: Store, machine: MachineStore | undefined, at: string): void {
  if (!machine) return;
  try {
    machine.write(ownShare(store, at));
  } catch {
    // The next tick writes it again.
  }
}

/** The machine's budgets and the other projects' shares, read once; without a machine store the defaults and no one else. */
export interface MachineView {
  budgets: Budgets;
  others: ProjectShare[];
}

/** The machine's view at `at`: another project's running sessions count only while its file is younger than `STALE_MS`. */
export function machineView(machine: MachineStore | undefined, at: string): MachineView {
  if (!machine) return { budgets: { ...DEFAULT_BUDGETS }, others: [] };
  const now = Date.parse(at);
  return { budgets: machine.budgets(), others: machine.others().map((share) => (now - Date.parse(share.at) > STALE_MS ? { ...share, running: [] } : share)) };
}

/** Paid extra usage another project read stops this one only while the reading is this fresh; older, its project's own stop holds. */
export const OVERAGE_FRESH_MS = 15 * 60_000;

/**
 * The newest reading of this project and the others on the machine at `at`. Another project's reading dated after `at` is left out,
 * and its paid extra usage counts only while the reading is under `OVERAGE_FRESH_MS` old (a person looks at the project that read it).
 */
export function machineReading(store: Store, view: MachineView, at: string, own: UsageSample | null = store.latestUsageSample()): UsageSample | null {
  const now = Date.parse(at);
  const others = view.others.flatMap((share) => {
    const reading = share.reading;
    if (!reading || !(Date.parse(reading.at) <= now)) return [];
    return [reading.usingOverage && now - Date.parse(reading.at) > OVERAGE_FRESH_MS ? { ...reading, usingOverage: false } : reading];
  });
  return newestReading([own, ...others]);
}

/** The other projects' sessions running now. */
export function runningElsewhere(view: MachineView): number {
  return view.others.reduce((sum, share) => sum + share.running.length, 0);
}

/**
 * Whether a session draws on the plan's usage windows: not one on an API key (its cost is dollars, `costUsd`) nor one on a provider
 * that counts a monthly allowance. Only these share a window's rise, in the pacing's estimate and in each session's.
 */
export function drawsOnWindows(session: Pick<Session, "costUsd" | "provider" | "setupFailed">): boolean {
  return !session.setupFailed && session.costUsd === undefined && !providerNamed(session.provider).allowance;
}

/** A session that still runs (a step's or a person's chat turn). */
export function isLive(session: Session): boolean {
  return !session.finishedAt && !OVER.includes(session.status);
}

/** The other projects' histories as the machine's store reads them (#384). */
export type Histories = readonly (ProjectHistory & { key: string })[];

/** The part another project's use counts under in the attribution (`who`). */
export const projectWho = (key: string): string => `project:${key}`;

/**
 * The other projects' sessions, as the attribution takes them: each under its project. A session still running in a history older
 * than two of its writes ended when the history was written (its server stopped).
 */
export function sessionsElsewhere(histories: Histories, to: number): UsageSession[] {
  return histories.flatMap((history) => {
    const written = Date.parse(history.at);
    const stopped = to - written > 2 * HISTORY_EVERY_MS;
    return history.sessions.map((session, index): UsageSession => {
      const finishedAt = session.finishedAt ?? (stopped ? history.at : undefined);
      return { ref: { host: "machine", kind: "session", id: `${history.key}:${index}` }, role: "implement", who: projectWho(history.key), startedAt: session.startedAt, ...(finishedAt ? { finishedAt } : {}), ...(session.agent ? { agentSession: session.agent } : {}) };
    });
  });
}

/** What a window's rise between `from` and `to` is split among: the readings, and the sessions that ran. */
export interface WindowSplit {
  /** This project's readings alone (its forecast reads them). */
  own: UsageSample[];
  /** This project's readings and the other projects', oldest first. */
  samples: UsageSample[];
  /** This project's sessions that draw on the windows, by role, and the other projects' sessions, each under its project. */
  sessions: UsageSession[];
  /**
   * The agent sessions' tokens on this machine, without this project's sessions that draw on no window; absent
   * without the logs. A rise is split by them where they reach (`attributeUsage`, `sessionUse`, `usagePlot`).
   */
  local?: LocalTokens;
}

/**
 * The one split of the windows (#384), for the Usage tab, each session's share and the pace's estimate:
 * every rise goes to the sessions that ran then, of this project (only those that draw on the windows) and of the other projects on
 * the machine (`histories`), by their tokens in the machine's logs (`local`) where those reach, else by run time. Without histories
 * (no machine store) it is this project's alone. `tokens` gives a finished session's count from its stream.
 */
export function windowSplit(store: Store, sessions: readonly Session[], histories: Histories, range: { from: number; to: number }, tokens?: (session: Session) => number | undefined, local: LocalTokens | undefined = localTokensNow()): WindowSplit {
  const { from, to } = range;
  const own = store.usageSamplesSince(new Date(from).toISOString()).filter((sample) => Date.parse(sample.at) <= to);
  const inTime = (sample: UsageSample) => Date.parse(sample.at) >= from && Date.parse(sample.at) <= to;
  const samples = histories.length === 0 ? own : [...own, ...histories.flatMap((history) => history.readings.filter(inTime))].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const mine = sessions.filter((session) => drawsOnWindows(session) && ranBetween(session, from, to)).map((session): UsageSession => {
    const count = session.finishedAt === undefined ? undefined : tokens?.(session);
    return { ref: session.ref, role: session.role, startedAt: session.startedAt, ...(session.finishedAt ? { finishedAt: session.finishedAt } : {}), ...(count ? { tokens: count } : {}), ...(session.agentSessionId ? { agentSession: session.agentSessionId } : {}) };
  });
  const elsewhere = sessionsElsewhere(histories, to).filter((session) => ranBetween(session, from, to));
  // This project's sessions on an API key ran on the machine too, but their tokens are no one's share of a window.
  const free = local ? sessions.filter((session) => !drawsOnWindows(session) && session.agentSessionId).map((session) => ({ session: session.agentSessionId!, from: Date.parse(session.startedAt), to: session.finishedAt ? Date.parse(session.finishedAt) : to })) : [];
  return { own, samples, sessions: [...mine, ...elsewhere], ...(local ? { local: withoutRuns(local, free) } : {}) };
}

/** The pacing state the Usage tab shows: sessions running by role, the cap in use and why, and what waits for a person. */
export interface PacingState {
  at: string;
  running: Record<SessionRole, number>;
  ceiling: number;
  /** How many at once the pace allows now (at most the ceiling), and why no more. */
  cap: number;
  why: string;
  /** Set when the pace, not the ceiling, is what stops more sessions: the board's cards say so. */
  held?: PaceHold;
  /** The roles a usage budget stops from starting, each with when it goes on: the board's cards say so. Absent when none is. */
  budgetHeld?: Partial<Record<SessionRole, { resumeAt?: string }>>;
  /** Things waiting for a person, and the caps on new triage and new work. */
  waiting: number;
  caps: WaitingCaps;
  /** Why starts waited in the last tick that wanted to start something ("new triage waits: ..."). */
  waits: string[];
  /** The Items the last tick tried to start but could not, as something could not be read or written: by Item key, what that was ("the git remote", "Jira" or "GitHub"), for their cards (#646). */
  unreachable?: Record<string, string>;
  /** Triage again on Scope Soup's own choice (#217): the share of use it took in the last week, its share, and whether one more fits. */
  retriage?: { used: number; share: number; reason: string };
}

export interface Pacer {
  /** Whether one more session of `role` may start by the pace. Roles on a provider with a monthly allowance are not paced by the windows. */
  check(role: SessionRole): PaceDecision;
  /** A session of `role` started now: it counts as running for the next check. */
  started(role: SessionRole): void;
  /** How many at once the pace allows now, at most `ceiling`. */
  fits(ceiling: number): { count: number; reason: string; held?: PaceHold };
  /** Whether one more triage taken again on Scope Soup's own choice fits `settings.retriageShare` (#217). */
  retriage(): RetriageBudget;
}

/**
 * The pace for this tick, from the store's sessions and the machine's readings, budgets and running sessions (#384).
 * Estimates are worked out once, on the first check; another project's running session counts at this project's estimate of its role.
 * A start the pace allows is told to the machine at once, so another project's tick counts it before it runs.
 */
export function pacer(store: Store, config: ProjectConfig, at: string, machine?: MachineStore): Pacer {
  const now = Date.parse(at);
  const budget = machineView(machine, at).budgets;
  const sessions = store.list<Session>("session");
  let estimates: Record<SessionRole, SessionEstimate> | undefined;
  const estimate = (role: SessionRole): SessionEstimate => {
    if (!estimates) {
      const from = now - HISTORY_MS;
      const recent = sessions.filter((session) => drawsOnWindows(session) && Date.parse(session.startedAt) >= from && Date.parse(session.startedAt) <= now);
      // Split as the Usage tab splits it: a rise while another project ran is partly that project's.
      const split = windowSplit(store, sessions, machine?.histories() ?? [], { from, to: now });
      const options = { from, to: now, ...(split.local ? { local: split.local } : {}) };
      const used = { five_hour: sessionUse(split.samples, split.sessions, "five_hour", options), seven_day: sessionUse(split.samples, split.sessions, "seven_day", options) };
      const maxMs = config.settings.sessionTimeoutMinutes.value * 60_000;
      const past = (role: SessionRole): PastSession[] => recent.filter((session) => session.finishedAt && !session.chat && usageRole(session.role) === role).map((session) => {
        const key = refKey(session.ref);
        return {
          startedAt: Date.parse(session.startedAt), finishedAt: Date.parse(session.finishedAt!),
          use: { ...(used.five_hour.has(key) ? { five_hour: used.five_hour.get(key)! } : {}), ...(used.seven_day.has(key) ? { seven_day: used.seven_day.get(key)! } : {}) },
        };
      });
      estimates = { triage: estimateSession(past("triage"), maxMs), implement: estimateSession(past("implement"), maxMs), review: estimateSession(past("review"), maxMs) };
    }
    return estimates[role];
  };
  // A person's chat turn is not a step: the tick does not count it as running either.
  // Nor one that draws on no window (a provider with an allowance): it is paced by its allowance.
  const running = sessions.filter((session) => isLive(session) && !session.chat && drawsOnWindows(session)).map((session) => ({ role: usageRole(session.role), startedAt: Date.parse(session.startedAt) }));
  // The machine is read again for every check: the tick awaits git and the host between checks, and another project's tick may
  // start sessions or get a reading meanwhile. This project's own reading is the one the tick began with, as before.
  const own = store.latestUsageSample();
  const machineNow = () => {
    const view = machineView(machine, at);
    const elsewhere = view.others.flatMap((share) => share.running).map((each) => ({ role: usageRole(each.role), startedAt: Date.parse(each.startedAt) }));
    return { sample: machineReading(store, view, at, own), running: [...running, ...elsewhere].map((each) => ({ estimate: estimate(each.role), startedAt: each.startedAt })) };
  };
  return {
    check(role) {
      if (providerFor(config, role).allowance) return { allow: true, reason: "Paced by its monthly allowance." };
      const decision = paceCheck({ ...machineNow(), now, budget, next: estimate(role) });
      if (decision.allow) {
        setPending(store, { role: usageRole(role), startedAt: at });
        shareWithMachine(store, machine, at);
      }
      return decision;
    },
    started(role) {
      if (!providerFor(config, role).allowance) running.push({ role, startedAt: now });
      setPending(store);
      shareWithMachine(store, machine, at);
    },
    fits(ceiling) {
      return sessionsThatFit({ ...machineNow(), now, budget, next: estimate("implement") }, ceiling);
    },
    retriage() {
      // Each session counts its role's expected use: the triages taken again on Scope Soup's own choice (their events) against every
      // session started in the window, a person's chat turns and failed setups aside.
      const from = now - RETRIAGE_WINDOW_MS;
      const within = (at: string): boolean => Date.parse(at) >= from && Date.parse(at) <= now;
      const count = store.eventsOfKinds(["orchestrator.triage_again"], 2000).filter((event) => within(event.at) && (event.data as Record<string, unknown> | undefined)?.background === true).length;
      const next = estimate("triage").use;
      const all = { five_hour: 0, seven_day: 0 };
      for (const session of sessions) {
        if (session.chat || session.setupFailed || !within(session.startedAt)) continue;
        const use = estimate(usageRole(session.role)).use;
        all.five_hour += use.five_hour;
        all.seven_day += use.seven_day;
      }
      return retriageBudget({ share: config.settings.retriageShare.value, retriage: { five_hour: count * next.five_hour, seven_day: count * next.seven_day }, all, next });
    },
  };
}

/** How many things wait for a person (#223): Items parked for one here or read as such from another machine, Items with decisions to look at, drafts. */
export function waitingForPerson(items: readonly WorkItem[], jobs: Jobs): number {
  const open = items.filter((item) => item.state !== "done" && item.state !== "abandoned");
  return countWaiting(open.map((item) => {
    const job = jobs[refKey(item.ref)];
    return {
      asks: job ? parkedForPerson(phaseOf(job)) : item.needsDecision === true,
      openDecisions: openDecisions(item),
    };
  }), open.filter((item) => item.draft).length);
}

/** The caps on new triage and new work from the configuration. */
export function waitingCaps(config: ProjectConfig): WaitingCaps {
  return { triage: config.settings.waitingCapTriage.value, work: config.settings.waitingCapWork.value };
}

/** Keeps the pacing state for the Usage tab; written only when something other than its time changed. */
export function writePacing(store: Store, state: PacingState): void {
  const { at: _at, ...rest } = state;
  const before = store.getValue(KEYS.pacing);
  if (before) {
    try {
      const { at: _was, ...old } = JSON.parse(before) as PacingState;
      if (JSON.stringify(old) === JSON.stringify(rest)) return;
    } catch {
      // Rewritten below.
    }
  }
  store.setValue(KEYS.pacing, JSON.stringify(state));
}

/** The pacing state the tick last kept, or undefined. */
export function readPacing(store: Store): PacingState | undefined {
  const text = store.getValue(KEYS.pacing);
  if (!text) return undefined;
  try {
    return JSON.parse(text) as PacingState;
  } catch {
    return undefined;
  }
}

/** Live sessions by role, for the Usage tab. */
export function runningByRole(store: Store): Record<SessionRole, number> {
  const count: Record<SessionRole, number> = { triage: 0, implement: 0, review: 0 };
  for (const session of store.list<Session>("session")) if (isLive(session) && !session.chat) count[usageRole(session.role)]++;
  return count;
}
