// `GET /api/usage`: reads the readings and sessions from the store and the token counts from the
// session streams (read by each session's agent provider), then attributes with core.

import { readFileSync, statSync } from "node:fs";
import { forecastWindow } from "../core/forecast.ts";
import { buildIndex } from "../core/snapshot.ts";
import type { Snapshot } from "../core/snapshot.ts";
import { forecastLoad } from "../core/status.ts";
import { allowancePeriod, allowanceUse } from "../core/allowanceBudget.ts";
import { attributeUsage, forecastLine, sessionUse, usagePlot } from "../core/usage.ts";
import type { SessionUse, UsageSession } from "../core/usage.ts";
import type { AllowanceView, UsageView, UsagePageWindow } from "../core/views.ts";
import { refKey } from "../model/types.ts";
import type { Session, UsageSample, UsageWindowKind } from "../model/types.ts";
import type { Store } from "../store/store.ts";
import { allowanceElsewhere, allowanceSessionUse } from "../orchestrator/allowance.ts";
import { HISTORY_EVERY_MS, newestReading } from "../orchestrator/machineStore.ts";
import type { ProjectHistory, ProjectShare } from "../orchestrator/machineStore.ts";
import type { AllowancePlan } from "../orchestrator/allowance.ts";
import { drawsOnWindows, readPacing } from "../orchestrator/pacing.ts";
import { providerNamed } from "../orchestrator/providers/index.ts";
import { readSessionResult } from "../orchestrator/runner.ts";

const HOUR = 3600_000;
const MAX_DAYS = 30;

/** "5h", "7d", "<N>d" (1 to 30): the span in ms, or null when it is not one. Absent means 7d. */
export function parseSpan(text: string | null): { span: string; ms: number } | null {
  const match = /^(?:(5)h|(\d{1,2})d)$/.exec(text ?? "7d");
  if (!match) return null;
  if (match[1]) return { span: "5h", ms: 5 * HOUR };
  const days = Number(match[2]);
  return days >= 1 && days <= MAX_DAYS ? { span: `${days}d`, ms: days * 24 * HOUR } : null;
}

/** Token counts already read, by stream path: a finished stream does not change, so each is read once while its size and time stay. */
const tokensRead = new Map<string, { stamp: string; tokens: number | undefined }>();

/** The tokens a finished stream says it used, read by the provider that wrote it; undefined when it says none. */
export function streamTokens(path: string | undefined, provider?: string): number | undefined {
  if (!path) return undefined;
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  const stamp = `${provider ?? ""} ${stat.size} ${stat.mtimeMs}`;
  const known = tokensRead.get(path);
  if (known?.stamp === stamp) return known.tokens;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  // A provider may keep its counts in a file of its own beside the stream (a usage file).
  const beside = (suffix: string): string | undefined => {
    try {
      return readFileSync(`${path}${suffix}`, "utf8");
    } catch {
      return undefined;
    }
  };
  const tokens = providerNamed(provider).tokensIn(text, beside);
  tokensRead.set(path, { stamp, tokens });
  return tokens;
}

/**
 * What each of `wanted` used, in what its plan counts (decision 209), by Scope Soup's session id; a session with nothing known is
 * left out. Dollars only for a session on an API key; a monthly allowance's unit from the session's result (premium
 * requests); else each window's share as the pacing estimates it (`sessionUse` over every session that draws on the windows then).
 */
export function sessionUses(store: Store, wanted: readonly Session[], now: Date): Map<string, SessionUse> {
  const uses = new Map<string, SessionUse>();
  const windowed: Session[] = [];
  for (const session of wanted) {
    if (session.costUsd !== undefined) {
      uses.set(session.ref.id, { kind: "usd", usd: session.costUsd });
      continue;
    }
    const allowance = providerNamed(session.provider).allowance;
    if (allowance) {
      const used = allowance.used(readSessionResult(store, session.ref.id));
      if (used !== undefined) uses.set(session.ref.id, { kind: "allowance", used, unit: allowance.unit });
    } else if (session.finishedAt && !session.setupFailed) windowed.push(session);
  }
  if (windowed.length === 0) return uses;
  const to = now.getTime();
  // A reading from before the first session, to start its first rise; every session that drew on the windows then shares them.
  const from = Math.min(...windowed.map((session) => Date.parse(session.startedAt))) - 8 * 24 * HOUR;
  const samples = store.usageSamplesSince(new Date(from).toISOString()).filter((sample) => Date.parse(sample.at) <= to);
  const spans: UsageSession[] = store.list<Session>("session").filter((session) => drawsOnWindows(session) && Date.parse(session.startedAt) <= to && (session.finishedAt === undefined || Date.parse(session.finishedAt) >= from))
    .map((session) => ({ ref: session.ref, role: session.role, startedAt: session.startedAt, ...(session.finishedAt ? { finishedAt: session.finishedAt } : {}) }));
  const five = sessionUse(samples, spans, "five_hour", { from, to });
  const week = sessionUse(samples, spans, "seven_day", { from, to });
  for (const session of windowed) {
    const key = refKey(session.ref);
    if (!five.has(key) && !week.has(key)) continue;
    uses.set(session.ref.id, { kind: "windows", ...(five.has(key) ? { five_hour: five.get(key)! } : {}), ...(week.has(key) ? { seven_day: week.get(key)! } : {}) });
  }
  return uses;
}

/** How many even steps a span's plot is sampled in: about one per pixel column's worth, at most a few hundred. */
function plotSteps(ms: number): number {
  if (ms <= 5 * HOUR) return 150;
  if (ms <= 24 * HOUR) return 288;
  return Math.min(720, Math.round(ms / HOUR));
}

/** What the machine's store tells the Usage page (decisions 213 and 215). */
export interface MachineUsage {
  /** The other projects' shares: their newest readings and their month's requests. */
  others?: readonly ProjectShare[];
  /** The other projects' histories: their sessions and readings, so the account's use is split by project. */
  histories?: readonly (ProjectHistory & { key: string })[];
  /** This project's name. */
  name?: string;
}

/** The part another project's use counts under in the attribution (`who`). */
export const projectWho = (key: string): string => `project:${key}`;

/**
 * The other projects' sessions, as the attribution takes them: each under its project. A session still running in a history older
 * than two of its writes ended when the history was written (its server stopped).
 */
export function sessionsElsewhere(histories: readonly (ProjectHistory & { key: string })[], to: number): UsageSession[] {
  return histories.flatMap((history) => {
    const written = Date.parse(history.at);
    const stopped = to - written > 2 * HISTORY_EVERY_MS;
    return history.sessions.map((session, index): UsageSession => {
      const finishedAt = session.finishedAt ?? (stopped ? history.at : undefined);
      return { ref: { host: "machine", kind: "session", id: `${history.key}:${index}` }, role: "implement", who: projectWho(history.key), startedAt: session.startedAt, ...(finishedAt ? { finishedAt } : {}) };
    });
  });
}

/**
 * The Usage page, for the account (decision 215): per window the newest reading with the status line's forecast (planned with the
 * snapshot's sessions, pause and planned sessions), the budget, how full it got over the span, and who used it: this project's
 * roles, each other project on the machine, and outside Scope Soup (no session of any project ran).
 */
export function buildUsageView(store: Store, snapshot: Snapshot, span: { span: string; ms: number }, now: Date, budget?: Record<UsageWindowKind, number>, plans: readonly AllowancePlan[] = [], machine: MachineUsage = {}): UsageView {
  const others = machine.others ?? [];
  const histories = machine.histories ?? [];
  const to = now.getTime();
  const from = to - span.ms;
  // Readings from before the span too, so the first step of the span has its start and the plot knows who filled the
  // window since its last reset; the sessions of that time too.
  const since = from - 8 * 24 * HOUR;
  const ran = (session: Session, start: number) => {
    const end = session.finishedAt === undefined ? to : Date.parse(session.finishedAt);
    return Date.parse(session.startedAt) < to && end > start;
  };
  const usage: UsageSession[] = snapshot.sessions.filter((session) => ran(session, since)).map((session) => {
    const tokens = session.finishedAt === undefined ? undefined : streamTokens(session.streamPath, session.provider);
    return { ref: session.ref, role: session.role, startedAt: session.startedAt, ...(session.finishedAt ? { finishedAt: session.finishedAt } : {}), ...(tokens ? { tokens } : {}) };
  });
  const inSpan = usage.filter((session) => (session.finishedAt === undefined ? to : Date.parse(session.finishedAt)) > from);
  const samples = store.usageSamplesSince(new Date(since).toISOString()).filter((sample) => Date.parse(sample.at) <= to);
  // The account's readings: this project's and the other projects' (each reads the same windows), and every project's sessions.
  const inTime = (sample: UsageSample) => Date.parse(sample.at) >= since && Date.parse(sample.at) <= to;
  const accountSamples = histories.length === 0 ? samples : [...samples, ...histories.flatMap((history) => history.readings.filter(inTime))].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const elsewhere = sessionsElsewhere(histories, to).filter((session) => Date.parse(session.startedAt) < to && (session.finishedAt === undefined || Date.parse(session.finishedAt) > since));
  const accountSessions = [...usage, ...elsewhere];
  // The newest reading of any project on the machine (decision 213): the windows are the account's.
  const latest = newestReading([samples.at(-1), ...others.map((share) => share.reading)], to) ?? undefined;
  const load = forecastLoad(buildIndex(snapshot));
  const windows = (["five_hour", "seven_day"] as const).map((kind): UsagePageWindow => {
    const attribution = attributeUsage(accountSamples, accountSessions, kind, { from, to });
    const plot = usagePlot(accountSamples, accountSessions, kind, { from, to, steps: plotSteps(span.ms) });
    const reading = latest?.windows.find((window) => window.kind === kind);
    const view: UsagePageWindow = { ...attribution, plot, forecastLine: [] };
    if (budget) view.budget = budget[kind];
    if (latest && reading?.utilization !== undefined) {
      const forecast = forecastWindow(samples, kind, now, load) ?? undefined;
      // A window whose reset has passed with no newer reading has reset: nothing of Scope Soup's is in the new one.
      const reset = Date.parse(reading.resetsAt) <= to;
      const utilization = reset ? 0 : reading.utilization;
      view.current = { utilization, resetsAt: reading.resetsAt, at: latest.at, ...(reset ? { reset: true as const } : {}), ...(forecast ? { forecast } : {}) };
      view.forecastLine = reset ? [] : forecastLine(Date.parse(latest.at), utilization, Date.parse(reading.resetsAt), forecast);
    }
    return view;
  });
  const allowances = plans.map((plan): AllowanceView => {
    const period = allowancePeriod(to, plan.resetDay);
    const use = allowanceUse(allowanceSessionUse(store, plan.provider), period);
    // The month is the account's: the other projects on the machine count in what is used (decision 213).
    const elsewhere = allowanceUse(allowanceElsewhere(others, plan.provider, period), period).used;
    return {
      provider: plan.provider, label: plan.label, unit: plan.unit, setting: plan.setting, from: new Date(period.start).toISOString(), resetsAt: new Date(period.end).toISOString(),
      ...(plan.allowance !== undefined ? { allowance: plan.allowance } : {}), reserve: plan.reserve, used: use.used + elsewhere, ...(elsewhere > 0 ? { elsewhere } : {}), byRole: use.byRole, sessions: use.sessions,
    };
  });
  const pacing = readPacing(store);
  // The other projects by name, for the parts the attribution counts under their `who`.
  const projects = histories.map((history) => ({ who: projectWho(history.key), name: history.name })).sort((a, b) => a.name.localeCompare(b.name) || a.who.localeCompare(b.who));
  return { ...(pacing ? { pacing } : {}), ...(machine.name ? { project: machine.name } : {}), ...(projects.length > 0 ? { projects } : {}), now: now.toISOString(), span: span.span, from: new Date(from).toISOString(), to: now.toISOString(), windows, sessions: inSpan.length, withTokens: inSpan.filter((session) => session.tokens !== undefined).length, ...(allowances.length > 0 ? { allowances } : {}) };
}
