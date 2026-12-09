// The machine's store (decision 213): what the projects on one machine share for the pace, since the usage windows, the budgets and
// a provider's monthly allowance are the account's, not a project's. A folder, `pace` in Scope Soup's home (in the project's data folder when there
// is no home: a development checkout), holding:
// - `budgets.json`: the two budgets, set once per machine (Settings or the Usage tab of any project); each a number from 0 to 2,
//   or null for no cap (decision 226);
// - `projects/<key>.json`, one per project, written only by that project's server: its newest usage reading, its sessions running
//   now with its process id, and its sessions on a provider with a monthly allowance in the last month, with what each used.
// Each server writes its own file whole (a temporary file renamed over it), so servers writing at once never lose each other's
// lines and no lock is needed. A file whose process is gone, or that was not written for `STALE_MS` (a reused process id, a crash
// with a start on its way), still counts its reading and its requests, not its running sessions. A project's file names its config,
// so a project whose data folder moved is not counted twice; the file is on the project's offboarding manifest.

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { recordInManifest } from "../config/manifest.ts";
import type { AllowanceSessionUse } from "../core/allowanceBudget.ts";
import type { Budget, SessionRole, UsageSample, UsageWindowKind } from "../model/types.ts";

export type Budgets = Record<UsageWindowKind, Budget>;

/** 80 % of each window's even pace: the rest is kept for people's own use. */
export const DEFAULT_BUDGETS = { five_hour: 0.8, seven_day: 0.8 } satisfies Budgets;

/**
 * A project's running sessions count while its file is younger than this. Each server writes its file at least every
 * `HEARTBEAT_MS` (main.ts), whatever its tick does, so a slow tick does not drop them.
 */
export const STALE_MS = 5 * 60_000;
export const HEARTBEAT_MS = 60_000;

/** What one project tells the others. */
export interface ProjectShare {
  /** The server's process: its running sessions count only while it lives. */
  pid: number;
  at: string;
  /** The project's config file, as the OS compares paths: a file of the same project under another name is not counted. */
  config?: string;
  /** The newest usage reading this project got. */
  reading?: UsageSample;
  /** Its sessions running now that draw on the windows (a person's chat turns aside), and a start the pace allowed that is on its way. */
  running: { role: SessionRole; startedAt: string }[];
  /** Its sessions on a provider that counts a monthly allowance, started in the last month, with what each used. */
  allowance: (AllowanceSessionUse & { provider: string })[];
}

/**
 * What a project tells the others for splitting the windows' rises (decisions 215 and 220): its name, and over the last `HISTORY_MS`
 * its sessions' times (those that draw on the windows) and its readings (at most one per `READING_STEP_MS`). Kept apart from the
 * share, in `history/<key>.json`, since the pace reads the shares at every check and a history changes only every `HISTORY_EVERY_MS`.
 */
export interface ProjectHistory {
  at: string;
  config?: string;
  /** The project's name, as its board's header shows it. */
  name: string;
  /** Its sessions' starts and ends (none while one runs), and each one's agent session id, to find its tokens in the machine's logs (decision 227). */
  sessions: { startedAt: string; finishedAt?: string; agent?: string }[];
  readings: UsageSample[];
}

/** How far back a project's history goes: the Usage tab's longest span (30 days) and the week before it, which its plot reads. */
export const HISTORY_MS = 38 * 24 * 3600_000;
/** A project's readings in its history, at most one per this; the newest always. */
export const READING_STEP_MS = 10 * 60_000;
/** How often a project writes its history (main.ts); a session without an end in an older history ended by then. */
export const HISTORY_EVERY_MS = 5 * 60_000;

export interface MachineStore {
  budgets(): Budgets;
  /** Sets one budget or both, each 0 to 2 or null for no cap; returns both as they are now. */
  setBudgets(change: Partial<Budgets>): Budgets;
  /** The other projects' shares, with no running sessions for a project whose server is gone. */
  others(): ProjectShare[];
  /** Writes this project's share. */
  write(share: ProjectShare): void;
  /** The other projects' histories, each with its file's key. */
  histories(): (ProjectHistory & { key: string })[];
  /** Writes this project's history. */
  writeHistory(history: ProjectHistory): void;
}

/** Where the machine's store is: `pace` in Scope Soup's home, else in the project's data folder (then it is the project's alone). */
export function machineStoreDir(home: string | null, dataDir: string): string {
  return join(home ?? dataDir, "pace");
}

/** A project's file name: its data folder's name, made safe, and a short hash of the folder's path (case-insensitive on Windows). */
export function projectKey(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  const full = resolve(dataDir);
  const name = basename(resolve(full, "..")).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "project";
  const hash = createHash("sha256").update(platform === "win32" ? full.replace(/\//g, "\\").toLowerCase() : full).digest("hex").slice(0, 8);
  return `${name}-${hash}`;
}

/** A budget as saved: a number from 0 to 2, or null for no cap. */
function isBudget(value: unknown): value is Budget {
  return value === null || (typeof value === "number" && value >= 0 && value <= 2);
}

/** Each budget from 0 to 2 or null (no cap); anything else, or none, is the default. */
function budgetsOf(raw: unknown): Budgets {
  const given = (raw ?? {}) as Partial<Record<UsageWindowKind, unknown>>;
  const one = (kind: UsageWindowKind): Budget => {
    const value = given[kind];
    return isBudget(value) ? value : DEFAULT_BUDGETS[kind];
  };
  return { five_hour: one("five_hour"), seven_day: one("seven_day") };
}

/** A budget that is neither a number from 0 to 2 nor null (no cap), named; null when every given one is. */
export function budgetProblem(change: Partial<Record<UsageWindowKind, unknown>>): string | null {
  for (const [kind, value] of Object.entries(change)) if (!isBudget(value)) return `The ${kind === "five_hour" ? "5-hour" : "weekly"} budget must be a number from 0 to 2, or null for no cap.`;
  return null;
}

/** The newest of some readings, or null; with `now`, a reading dated after it is left out (as the forecast leaves it out). */
export function newestReading(readings: readonly (UsageSample | null | undefined)[], now?: number): UsageSample | null {
  let newest: UsageSample | null = null;
  for (const reading of readings) {
    if (!reading || (now !== undefined && !(Date.parse(reading.at) <= now))) continue;
    if (!newest || Date.parse(reading.at) > Date.parse(newest.at)) newest = reading;
  }
  return newest;
}

/** A path as the OS compares it: case-insensitive on Windows. */
export function configKey(configFile: string, platform: NodeJS.Platform = process.platform): string {
  const full = resolve(configFile);
  return platform === "win32" ? full.replace(/\//g, "\\").toLowerCase() : full;
}

/** Whether a process lives (one we may not signal lives too). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === "EPERM";
  }
}

function writeWhole(path: string, value: unknown, pretty = true): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, (pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)) + "\n");
  // On Windows a reader holding the file open can refuse the rename for a moment.
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(temp, path);
      return;
    } catch (error) {
      if (attempt >= 5) {
        rmSync(temp, { force: true });
        throw error;
      }
    }
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** A share as read from a file: null when it is no share; entries that are not well formed are left out. */
export function shareOf(raw: unknown): ProjectShare | null {
  if (!isObject(raw) || typeof raw.pid !== "number" || !isTime(raw.at) || !Array.isArray(raw.running) || !Array.isArray(raw.allowance)) return null;
  const running = raw.running.flatMap((each: unknown) => (isObject(each) && typeof each.role === "string" && isTime(each.startedAt) ? [{ role: each.role as SessionRole, startedAt: each.startedAt }] : []));
  const allowance = raw.allowance.flatMap((each: unknown) => {
    if (!isObject(each) || typeof each.provider !== "string" || typeof each.role !== "string" || !isTime(each.startedAt)) return [];
    if (each.used !== undefined && !(typeof each.used === "number" && Number.isFinite(each.used))) return [];
    return [{ provider: each.provider, role: each.role, startedAt: each.startedAt, ...(each.used !== undefined ? { used: each.used } : {}) }];
  });
  const reading = raw.reading;
  const good = isObject(reading) && isTime(reading.at) && Array.isArray(reading.windows)
    && reading.windows.every((window: unknown) => isObject(window) && (window.kind === "five_hour" || window.kind === "seven_day") && isTime(window.resetsAt) && (window.utilization === undefined || (typeof window.utilization === "number" && Number.isFinite(window.utilization))));
  return { pid: raw.pid, at: raw.at, ...(typeof raw.config === "string" ? { config: raw.config } : {}), ...(good ? { reading: reading as unknown as UsageSample } : {}), running, allowance };
}

/**
 * A history as written: times in ms, each session `[start, end, agent session id]` (end null while it runs, no id when it has none), each reading `[at, five-hour, weekly]`
 * with each window `[utilization, resets at]` or null. A month of a busy project stays a few hundred kilobytes.
 */
interface HistoryFile {
  at: string;
  config?: string;
  name: string;
  sessions: ([number, number | null] | [number, number | null, string])[];
  readings: [number, [number, number] | null, [number, number] | null][];
}

const KINDS = ["five_hour", "seven_day"] as const;

function historyFile(history: ProjectHistory): HistoryFile {
  const windowOf = (sample: UsageSample, kind: UsageWindowKind): [number, number] | null => {
    const window = sample.windows.find((each) => each.kind === kind);
    return window?.utilization === undefined ? null : [window.utilization, Date.parse(window.resetsAt)];
  };
  return {
    at: history.at, ...(history.config !== undefined ? { config: history.config } : {}), name: history.name,
    sessions: history.sessions.map((session) => {
      const times: [number, number | null] = [Date.parse(session.startedAt), session.finishedAt === undefined ? null : Date.parse(session.finishedAt)];
      return session.agent === undefined ? times : [...times, session.agent];
    }),
    readings: history.readings.map((sample) => [Date.parse(sample.at), windowOf(sample, "five_hour"), windowOf(sample, "seven_day")]),
  };
}

const isMs = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 8.64e15;

/** A history as read from a file: null when it is none; entries that are not well formed are left out. */
export function historyOf(raw: unknown): ProjectHistory | null {
  if (!isObject(raw) || !isTime(raw.at) || typeof raw.name !== "string" || !Array.isArray(raw.sessions) || !Array.isArray(raw.readings)) return null;
  const iso = (ms: number) => new Date(ms).toISOString();
  const sessions = raw.sessions.flatMap((each: unknown) => {
    if (!Array.isArray(each) || !isMs(each[0]) || !(each[1] === null || isMs(each[1]))) return [];
    return [{ startedAt: iso(each[0]), ...(each[1] === null ? {} : { finishedAt: iso(each[1]) }), ...(typeof each[2] === "string" ? { agent: each[2] } : {}) }];
  });
  const readings = raw.readings.flatMap((each: unknown): UsageSample[] => {
    if (!Array.isArray(each) || !isMs(each[0])) return [];
    const windows = KINDS.flatMap((kind, index) => {
      const window: unknown = each[index + 1];
      return Array.isArray(window) && typeof window[0] === "number" && Number.isFinite(window[0]) && isMs(window[1]) ? [{ kind, utilization: window[0], resetsAt: iso(window[1]) }] : [];
    });
    return windows.length === 0 ? [] : [{ at: iso(each[0]), windows }];
  });
  return { at: raw.at, ...(typeof raw.config === "string" ? { config: raw.config } : {}), name: raw.name, sessions, readings };
}

/** Readings for a history, oldest first: since `from`, at most one per `READING_STEP_MS`, and the newest. */
export function thinReadings(samples: readonly UsageSample[], from: number): UsageSample[] {
  const kept: UsageSample[] = [];
  for (const sample of samples) {
    const at = Date.parse(sample.at);
    if (!(at >= from)) continue;
    const last = kept.at(-1);
    if (!last || at - Date.parse(last.at) >= READING_STEP_MS) kept.push(sample);
  }
  const newest = samples.at(-1);
  if (newest && kept.at(-1) !== newest && Date.parse(newest.at) >= from) kept.push(newest);
  return kept;
}

/** This project's file in the store in `dir`. */
export const projectFile = (dir: string, key: string): string => join(dir, "projects", `${key}.json`);
/** This project's history in the store in `dir`. */
export const historyPath = (dir: string, key: string): string => join(dir, "history", `${key}.json`);

export interface FolderOptions {
  /** This project's config file: written in its share, and a share of the same config under another name is not read. */
  config?: string;
  /** `processAlive`, replaceable for tests. */
  alive?: (pid: number) => boolean;
}

/** The store in `dir`, as the project `key` sees it. */
export function folderMachineStore(dir: string, key: string, options: FolderOptions = {}): MachineStore {
  const alive = options.alive ?? processAlive;
  const own = options.config === undefined ? undefined : configKey(options.config);
  const budgetsFile = join(dir, "budgets.json");
  const projects = join(dir, "projects");
  const historyDir = join(dir, "history");
  // Histories read, by file: the pace reads them at every tick (decision 220), and each is written only every `HISTORY_EVERY_MS`.
  const historiesRead = new Map<string, { stamp: string; history: ProjectHistory | null }>();
  const readHistory = (path: string): ProjectHistory | null => {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    const stamp = `${stat.size} ${stat.mtimeMs}`;
    const known = historiesRead.get(path);
    if (known?.stamp === stamp) return known.history;
    const history = historyOf(readJson(path));
    historiesRead.set(path, { stamp, history });
    return history;
  };
  return {
    budgets: () => budgetsOf(readJson(budgetsFile)),
    setBudgets(change) {
      const next = { ...budgetsOf(readJson(budgetsFile)), ...change };
      mkdirSync(dir, { recursive: true });
      writeWhole(budgetsFile, next);
      return next;
    },
    others() {
      let names: string[];
      try {
        names = readdirSync(projects).filter((name) => name.endsWith(".json") && name !== `${key}.json`);
      } catch {
        return [];
      }
      return names.flatMap((name) => {
        const share = shareOf(readJson(join(projects, name)));
        if (!share || (own !== undefined && share.config === own)) return [];
        return [alive(share.pid) ? share : { ...share, running: [] }];
      });
    },
    write(share) {
      mkdirSync(projects, { recursive: true });
      writeWhole(projectFile(dir, key), own === undefined ? share : { ...share, config: own });
    },
    histories() {
      let names: string[];
      try {
        names = readdirSync(historyDir).filter((name) => name.endsWith(".json") && name !== `${key}.json`);
      } catch {
        return [];
      }
      return names.flatMap((name) => {
        const history = readHistory(join(historyDir, name));
        return !history || (own !== undefined && history.config === own) ? [] : [{ ...history, key: name.slice(0, -".json".length) }];
      });
    },
    writeHistory(history) {
      mkdirSync(historyDir, { recursive: true });
      writeWhole(historyPath(dir, key), historyFile(own === undefined ? history : { ...history, config: own }), false);
    },
  };
}

/**
 * The store a project's server uses: in `machineStoreDir(home, dataDir)`, its file named after the data folder and carrying the
 * config's path. The file is put on the project's offboarding manifest, so offboarding lists it and can remove it.
 */
export function openMachineStore(home: string | null, dataDir: string, configFile: string | null): MachineStore {
  const dir = machineStoreDir(home, dataDir);
  const key = projectKey(dataDir);
  if (configFile) {
    recordInManifest(configFile, [
      { kind: "folder", path: projectFile(dir, key), what: "this project's file in the machine's pace store (its readings and running sessions for the other projects)" },
      { kind: "folder", path: historyPath(dir, key), what: "this project's history in the machine's pace store (its sessions' times and readings, for the other projects' Usage tab)" },
    ], "scopesoup");
  }
  return folderMachineStore(dir, key, configFile ? { config: configFile } : {});
}

/** One machine's store in memory, for the simulator, the demo and tests: `project(key)` is what that project sees. */
export function memoryMachine(budgets: Budgets = DEFAULT_BUDGETS): { project(key: string): MachineStore; shares: Map<string, ProjectShare>; histories: Map<string, ProjectHistory> } {
  let set = { ...budgets };
  const shares = new Map<string, ProjectShare>();
  const histories = new Map<string, ProjectHistory>();
  return {
    shares,
    histories,
    project: (key) => ({
      budgets: () => ({ ...set }),
      setBudgets(change) {
        set = { ...set, ...change };
        return { ...set };
      },
      others: () => [...shares].filter(([name]) => name !== key).map(([, share]) => share),
      write(share) {
        shares.set(key, share);
      },
      histories: () => [...histories].filter(([name]) => name !== key).map(([name, history]) => ({ ...history, key: name })),
      writeHistory(history) {
        histories.set(key, history);
      },
    }),
  };
}
