// Several projects on one machine, one pace (decision 213): the smallest world that can check it. The lifecycle simulator plays one
// project (several machines in `multi.ts`, each with its own windows), so this is a focused property test of its own: two to four
// projects, each its own store and its own ceiling, sharing one machine's store (`memoryMachine`), each dispatching as the tick does
// (`shareWithMachine` at the tick's start, then `pacer` with `check` and `started`), with ticks of several projects under way at once
// and their checks interleaved, readings that arrive at one project, sessions that end, a heartbeat, and a clock that moves.
//
// The invariant, checked after every start with the checker's own copy of the pace: all projects together stay under the pace line
// plus one session. With sessions running anywhere on the machine, each live window's use (the newest reading any project told the
// machine, plus what every running session of every project is still expected to add) stays at or under the line at the end of the
// new session plus one session's use, or, when nothing ran anywhere on the machine (the kick), the window is under its line now or
// fresh; without a live reading, one session at a time on the machine. "The newest reading" is the one the tick paces by: its own
// project's from the tick's start (as the single-project pace always read it), the others' as they are at the check. Sessions here end without history, so each is expected to use the default.
// Seeds 1 to 40 with 150 steps; with SCOPESOUP_LONG=1 seeds 1 to 400. SCOPESOUP_SIM_SEED=17 plays that seed alone.

import assert from "node:assert/strict";
import { it } from "node:test";
import { validateConfig } from "../config/validate.ts";
import type { ProjectConfig } from "../config/types.ts";
import { DEFAULT_ESTIMATE } from "../core/forecast.ts";
import type { Session, UsageSample, UsageWindowKind } from "../model/types.ts";
import { DEFAULT_BUDGETS, memoryMachine, newestReading } from "../orchestrator/machineStore.ts";
import { isLive, pacer, setPending, shareWithMachine } from "../orchestrator/pacing.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import { random } from "./random.ts";
import type { Rng } from "./random.ts";

const LONG = process.env.SCOPESOUP_LONG === "1";
const ONE = process.env.SCOPESOUP_SIM_SEED ? Number(process.env.SCOPESOUP_SIM_SEED) : undefined;
const SEEDS = LONG ? 400 : 40;
const STEPS = 150;

const MINUTE = 60_000;
const LENGTH: Record<UsageWindowKind, number> = { five_hour: 5 * 60 * MINUTE, seven_day: 7 * 24 * 60 * MINUTE };
const T0 = Date.parse("2026-12-01T08:00:00.000Z");
const KINDS = ["five_hour", "seven_day"] as const;

interface Project {
  key: string;
  store: Store;
  config: ProjectConfig;
}

function configWith(ceiling: number): ProjectConfig {
  const result = validateConfig({ project: "synthetic", machineName: "laptop-a", repoPath: "/srv/clone", level: 2, settings: { maxParallelSessions: { value: ceiling } } }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  return result.config;
}

const live = (project: Project): Session[] => project.store.list<Session>("session").filter((session) => isLive(session) && !session.chat);

/** The pace line of a window at a time (the checker's own copy). */
function line(kind: UsageWindowKind, resetsAt: number, at: number): number {
  return (DEFAULT_BUDGETS[kind] * Math.min(LENGTH[kind], Math.max(0, at - (resetsAt - LENGTH[kind])))) / LENGTH[kind];
}

/** What is wrong after a start on the machine, or null. `before`: the sessions running on the machine before it. */
function overThePace(reading: UsageSample | null, running: readonly Session[], before: number, now: number): string | null {
  const windows = (reading?.windows ?? []).filter((window) => window.utilization !== undefined && Date.parse(window.resetsAt) > now);
  if (windows.length === 0) return running.length > 1 ? `${running.length} sessions run on the machine with no live reading` : null;
  const readAt = Date.parse(reading!.at);
  const { use, durationMs } = DEFAULT_ESTIMATE;
  for (const window of windows) {
    const kind = window.kind;
    const resetsAt = Date.parse(window.resetsAt);
    const used = window.utilization!;
    const ahead = running.reduce((sum, session) => sum + use[kind] * Math.min(1, Math.max(0, 1 - (readAt - Date.parse(session.startedAt)) / durationMs)), 0);
    const end = Math.min(now + durationMs, resetsAt);
    const bound = line(kind, resetsAt, end) + use[kind];
    if (used + ahead <= bound + 1e-9) continue;
    // Over the line plus one session is still the kick when nothing ran on the machine and the window is under its line now or fresh.
    if (before === 0 && (used <= line(kind, resetsAt, now) + 1e-9 || used <= use[kind] + 1e-9)) continue;
    if (before === 0) return `the kick started a session with the ${kind} window at ${used}, over its line ${line(kind, resetsAt, now).toFixed(3)} and not fresh, and over its line plus one session by the session's end`;
    return `${running.length} sessions on the machine put the ${kind} window at about ${(used + ahead).toFixed(3)}, over its line plus one session (${bound.toFixed(3)})`;
  }
  return null;
}

/** One run: the steps it took and what broke, if anything. */
function play(seed: number): { failure: string | null; starts: number; steps: string[] } {
  const rng: Rng = random(seed);
  const machine = memoryMachine();
  const projects: Project[] = Array.from({ length: 2 + rng.int(3) }, (_, n) => ({ key: `p${n}`, store: openStore(":memory:"), config: configWith(1 + rng.int(6)) }));
  let now = T0;
  const resets: Record<UsageWindowKind, number> = { five_hour: T0 + (10 + rng.int(290)) * MINUTE, seven_day: T0 + (60 + rng.int(7 * 24 * 60 - 60)) * MINUTE };
  const used: Record<UsageWindowKind, number> = { five_hour: rng.next() * 0.3, seven_day: rng.next() * 0.3 };
  const steps: string[] = [];
  let sessions = 0;
  let starts = 0;
  /** The ticks under way: each pacer, and its project's own reading when the tick began (the one the tick paces by). */
  const open = new Map<string, { pace: ReturnType<typeof pacer>; own: UsageSample | null }>();
  const iso = (ms: number) => new Date(ms).toISOString();
  try {
    for (let step = 0; step < STEPS; step++) {
      const action = rng.weighted({ open: 3, check: 6, reading: 3, end: 2, clock: 3 });
      const project = rng.pick(projects)!;
      if (action === "clock") {
        // A tick takes seconds, not minutes: the ticks under way end before the clock moves. Every server writes its file each
        // minute whatever its tick does (the heartbeat), so the others keep counting its running sessions.
        open.clear();
        now += (1 + rng.int(30)) * MINUTE;
        for (const each of projects) shareWithMachine(each.store, machine.project(each.key), iso(now));
        for (const kind of KINDS) if (resets[kind] <= now) {
          resets[kind] += LENGTH[kind];
          used[kind] = 0;
        }
        steps.push(`clock ${iso(now)}`);
      } else if (action === "reading") {
        // The account's use rises with what runs anywhere, and with use outside Scope Soup; the reading arrives at one project.
        const running = projects.reduce((sum, each) => sum + live(each).length, 0);
        for (const kind of KINDS) used[kind] = Math.min(1, used[kind] + running * rng.next() * DEFAULT_ESTIMATE.use[kind] * 0.5 + (rng.chance(0.2) ? rng.next() * 0.05 : 0));
        project.store.addUsageSample({ at: iso(now), status: "allowed", windows: KINDS.map((kind) => ({ kind, utilization: used[kind], resetsAt: iso(resets[kind]) })) });
        steps.push(`reading at ${project.key}: ${used.five_hour.toFixed(3)} ${used.seven_day.toFixed(3)}`);
      } else if (action === "end") {
        const session = rng.pick(live(project));
        if (!session) continue;
        // Ended with no history (a failed setup draws on no window), so every session keeps the default estimate.
        project.store.put<Session>({ ...session, status: "failed", finishedAt: iso(now), setupFailed: true }, "test", iso(now));
        steps.push(`end ${session.ref.id} at ${project.key}`);
      } else if (action === "open") {
        // A tick begins as the real one does: it clears a start left from its last tick, tells the machine, and makes its pacer.
        // Several ticks are under way at once, as their awaits of git and the host let them overlap.
        if (open.has(project.key)) continue;
        const at = iso(now);
        setPending(project.store);
        shareWithMachine(project.store, machine.project(project.key), at);
        open.set(project.key, { pace: pacer(project.store, project.config, at, machine.project(project.key)), own: project.store.latestUsageSample() });
        steps.push(`tick begins at ${project.key}`);
      } else {
        // One check of a tick under way, and its start when allowed; a refusal or the ceiling ends the tick.
        const key = rng.pick([...open.keys()]);
        if (key === undefined) continue;
        const ticking = projects.find((each) => each.key === key)!;
        const { pace, own } = open.get(key)!;
        if (live(ticking).length >= ticking.config.settings.maxParallelSessions.value || !pace.check("implement").allow) {
          open.delete(key);
          steps.push(`tick ends at ${key}`);
          continue;
        }
        const at = iso(now);
        const before = projects.reduce((sum, each) => sum + live(each).length, 0);
        ticking.store.put<Session>({ ref: { host: "scopesoup", kind: "session", id: `s${++sessions}` }, role: "implement", subject: { host: "fake", kind: "work", id: String(sessions) }, status: "running", attempt: 1, startedAt: at }, "test", at);
        pace.started("implement");
        starts++;
        steps.push(`start s${sessions} at ${key}`);
        // By the readings the pace had: its own from the tick's start, the others' as they are now.
        const reading = newestReading([own, ...machine.project(key).others().map((share) => share.reading)]);
        const wrong = overThePace(reading, projects.flatMap(live), before, now);
        if (wrong) return { failure: wrong, starts, steps };
      }
    }
    return { failure: null, starts, steps };
  } finally {
    for (const each of projects) each.store.close();
  }
}

it("all projects on a machine together stay under the pace line plus one session", () => {
  let starts = 0;
  for (const seed of ONE !== undefined ? [ONE] : Array.from({ length: SEEDS }, (_, i) => i + 1)) {
    const result = play(seed);
    starts += result.starts;
    if (result.failure) assert.fail(`Seed ${seed}: ${result.failure}. Replay with SCOPESOUP_SIM_SEED=${seed}. The last steps:\n${result.steps.slice(-15).join("\n")}`);
  }
  assert.ok(starts > SEEDS, `the runs started sessions (${starts})`);
});
