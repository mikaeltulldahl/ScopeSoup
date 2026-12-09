// The machine's store (decision 213): what the projects on one machine share for the pace, since the usage windows, the budgets and
// a provider's monthly allowance are the account's, not a project's. A folder, `pace` in Scope Soup's home (in the project's data folder when there
// is no home: a development checkout), holding:
// - `budgets.json`: the two budgets, set once per machine (Settings or the Usage tab of any project);
// - `projects/<key>.json`, one per project, written only by that project's server: its newest usage reading, its sessions running
//   now with its process id, and its sessions on a provider with a monthly allowance in the last month, with what each used.
// Each server writes its own file whole (a temporary file renamed over it), so servers writing at once never lose each other's
// lines and no lock is needed. A file whose process is gone, or that was not written for `STALE_MS` (a reused process id, a crash
// with a start on its way), still counts its reading and its requests, not its running sessions. A project's file names its config,
// so a project whose data folder moved is not counted twice; the file is on the project's offboarding manifest.

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { recordInManifest } from "../config/manifest.ts";
import type { AllowanceSessionUse } from "../core/allowanceBudget.ts";
import type { SessionRole, UsageSample, UsageWindowKind } from "../model/types.ts";

export type Budgets = Record<UsageWindowKind, number>;

/** 80 % of each window's even pace: the rest is kept for people's own use. */
export const DEFAULT_BUDGETS: Budgets = { five_hour: 0.8, seven_day: 0.8 };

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
  /** Its sessions running now (a person's chat turns aside), and a start the pace allowed that is on its way. */
  running: { role: SessionRole; startedAt: string }[];
  /** Its sessions on a provider that counts a monthly allowance, started in the last month, with what each used. */
  allowance: (AllowanceSessionUse & { provider: string })[];
}

export interface MachineStore {
  budgets(): Budgets;
  /** Sets one budget or both, each 0 to 2; returns both as they are now. */
  setBudgets(change: Partial<Budgets>): Budgets;
  /** The other projects' shares, with no running sessions for a project whose server is gone. */
  others(): ProjectShare[];
  /** Writes this project's share. */
  write(share: ProjectShare): void;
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

/** Each budget from 0 to 2; anything else is the default. */
function budgetsOf(raw: unknown): Budgets {
  const given = (raw ?? {}) as Partial<Record<UsageWindowKind, unknown>>;
  const one = (kind: UsageWindowKind): number => {
    const value = given[kind];
    return typeof value === "number" && value >= 0 && value <= 2 ? value : DEFAULT_BUDGETS[kind];
  };
  return { five_hour: one("five_hour"), seven_day: one("seven_day") };
}

/** A budget that is no number from 0 to 2, named; null when every given one is. */
export function budgetProblem(change: Partial<Budgets>): string | null {
  for (const [kind, value] of Object.entries(change)) if (typeof value !== "number" || !(value >= 0 && value <= 2)) return `The ${kind === "five_hour" ? "5-hour" : "weekly"} budget must be a number from 0 to 2.`;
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

function writeWhole(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n");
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

/** This project's file in the store in `dir`. */
export const projectFile = (dir: string, key: string): string => join(dir, "projects", `${key}.json`);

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
  };
}

/**
 * The store a project's server uses: in `machineStoreDir(home, dataDir)`, its file named after the data folder and carrying the
 * config's path. The file is put on the project's offboarding manifest, so offboarding lists it and can remove it.
 */
export function openMachineStore(home: string | null, dataDir: string, configFile: string | null): MachineStore {
  const dir = machineStoreDir(home, dataDir);
  const key = projectKey(dataDir);
  if (configFile) recordInManifest(configFile, [{ kind: "folder", path: projectFile(dir, key), what: "this project's file in the machine's pace store (its readings and running sessions for the other projects)" }], "scopesoup");
  return folderMachineStore(dir, key, configFile ? { config: configFile } : {});
}

/** One machine's store in memory, for the simulator, the demo and tests: `project(key)` is what that project sees. */
export function memoryMachine(budgets: Budgets = DEFAULT_BUDGETS): { project(key: string): MachineStore; shares: Map<string, ProjectShare> } {
  let set = { ...budgets };
  const shares = new Map<string, ProjectShare>();
  return {
    shares,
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
    }),
  };
}
