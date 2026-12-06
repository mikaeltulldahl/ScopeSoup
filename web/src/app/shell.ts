// The app's page (decision 174): what it reads from /app/api/status, which tab the address names, and the tabs' names. Pure.

export type ProcessState = "starting" | "running" | "stopping" | "stopped" | "failed";
export type WorkState = "started" | "paused" | "stopped";

export interface AppProject {
  slug: string;
  name: string;
  state: ProcessState;
  error?: string;
  logFile: string;
}

export interface AppStatus {
  app: "scopesoup";
  version: string;
  projects: AppProject[];
  startup: Switch;
  tray: Switch;
  /** Why this machine's list of projects cannot be read now. */
  listProblem?: string;
  /** The tab the page was last asked to show (`scopesoup open`, the tray's Open); `n` counts the asks. */
  shown?: { slug: string | null; n: number };
}

export type Switch = { available: true; on: boolean; problem?: string } | { available: false; why: string };

/** The tab the address names: a project's slug, "new" for the "+" tab, or null for none named. */
export function tabFromHash(hash: string): string | null {
  const name = hash.replace(/^#\/?/, "");
  return /^[a-z0-9-]{1,64}$/.test(name) ? name : null;
}

export const NEW_TAB = "new";

/** The tab to show: the one named when it is there, else the first project's, else the "+" tab. */
export function shownTab(named: string | null, projects: readonly AppProject[]): string {
  if (named === NEW_TAB) return NEW_TAB;
  if (named && projects.some((project) => project.slug === named)) return named;
  return projects[0]?.slug ?? NEW_TAB;
}

/** Each tab's name; two projects of one name are told apart by the end of their slug. */
export function tabLabels(projects: readonly AppProject[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const project of projects) counts.set(project.name, (counts.get(project.name) ?? 0) + 1);
  return new Map(projects.map((project) => [project.slug, (counts.get(project.name) ?? 0) > 1 ? `${project.name} (${project.slug.slice(-6)})` : project.name]));
}

export const STATE_WORDS: Readonly<Record<ProcessState, string>> = {
  starting: "starting",
  running: "running",
  stopping: "stopping",
  stopped: "not running",
  failed: "stopped with an error",
};

export const WORK_WORDS: Readonly<Record<WorkState, string>> = {
  started: "agents started",
  paused: "paused",
  stopped: "stopped",
};

/** The tab's hover: the project's server and, while it runs, its work. */
export function tabTitle(project: AppProject, work: WorkState | undefined): string {
  return `${project.name}: ${STATE_WORDS[project.state]}${project.state === "running" && work ? `, ${WORK_WORDS[work]}` : ""}`;
}
