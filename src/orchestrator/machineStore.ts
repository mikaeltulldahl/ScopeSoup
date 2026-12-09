// The machine's store (decision 213): what the projects on one machine share for the pace, since the usage windows, the budgets and
// a provider's monthly allowance are the account's, not a project's. A folder, `pace` in Scope Soup's home (in the project's data folder when there
// is no home: a development checkout), holding:
// - `budgets.json`: the two budgets, set once per machine (Settings or the Usage tab of any project);
// - `projects/<key>.json`, one per project, written only by that project's server: its newest usage reading, its sessions running
//   now with its process id, and its sessions on a provider with a monthly allowance in the last month, with what each used.
// Each server writes its own file whole (a temporary file renamed over it), so servers writing at once never lose each other's
// lines and no lock is needed. A file whose process is gone still counts its reading and its requests, not its running sessions.

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { AllowanceSessionUse } from "../core/allowanceBudget.ts";
import type { SessionRole, UsageSample, UsageWindowKind } from "../model/types.ts";

export type Budgets = Record<UsageWindowKind, number>;

/** 80 % of each window's even pace: the rest is kept for people's own use. */
export const DEFAULT_BUDGETS: Budgets = { five_hour: 0.8, seven_day: 0.8 };

/** What one project tells the others. */
export interface ProjectShare {
  /** The server's process: its running sessions count only while it lives. */
  pid: number;
  at: string;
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

/** The newest of some readings, or null. */
export function newestReading(readings: readonly (UsageSample | null | undefined)[]): UsageSample | null {
  let newest: UsageSample | null = null;
  for (const reading of readings) if (reading && (!newest || Date.parse(reading.at) > Date.parse(newest.at))) newest = reading;
  return newest;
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

function shareOf(raw: unknown): ProjectShare | null {
  if (typeof raw !== "object" || raw === null) return null;
  const share = raw as Partial<ProjectShare>;
  if (typeof share.pid !== "number" || typeof share.at !== "string" || !Array.isArray(share.running) || !Array.isArray(share.allowance)) return null;
  return share as ProjectShare;
}

/** The store in `dir`, as the project `key` sees it. `alive` is `processAlive`, replaceable for tests. */
export function folderMachineStore(dir: string, key: string, alive: (pid: number) => boolean = processAlive): MachineStore {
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
        if (!share) return [];
        return [alive(share.pid) ? share : { ...share, running: [] }];
      });
    },
    write(share) {
      mkdirSync(projects, { recursive: true });
      writeWhole(join(projects, `${key}.json`), share);
    },
  };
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
