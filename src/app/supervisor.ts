// Runs one Scope Soup process per project for the app (decision 174). Each is `scopesoup start` with the project's config,
// on a port the system picks (SCOPESOUP_PORT=0), read back from its "Scope Soup is listening on <url>" line. Its output goes to
// `scopesoup.log` in the project's data folder. The app ends it with a line "quit" on its input (src/main.ts, SCOPESOUP_APP_CHILD):
// it stops as Ctrl-C stops it (running sessions ended as Stop ends them). One that has not ended after `quitTimeoutMs` is
// killed, by its own process id. An upgrade restarts a project by itself through the launcher; the app reads its new port.

import { dirname, join } from "node:path";
import type { ServerSpec } from "../open.ts";
import type { ProjectEntry } from "./projects.ts";

export type ProcessState = "starting" | "running" | "stopping" | "stopped" | "failed";

/** A running project process, as the supervisor needs it; a test fakes it. */
export interface ChildHandle {
  pid: number | undefined;
  /** Called with each chunk of the process's output (stdout and stderr). */
  onOutput(listener: (text: string) => void): void;
  onExit(listener: (code: number | null) => void): void;
  /** Writes to its input, then closes it when `end`. */
  send(text: string, end: boolean): void;
  /** Ends it and what it started, by its own process id. */
  kill(): void;
}

export interface SupervisorDeps {
  spawn(spec: ServerSpec): ChildHandle;
  /** Appends to the project's log file. */
  log(file: string, text: string): void;
  /** How the project's process is started: the launcher, or this checkout's main.ts. */
  spec(configFile: string, logFile: string, dataDir: string, env: Record<string, string | undefined>): ServerSpec;
  setTimer(run: () => void, ms: number): { cancel(): void };
  /** The clock, in milliseconds; default `Date.now`. */
  now?(): number;
}

/** How long a project must be missing from the list before it is quit: longer than a config written again takes. */
export const ABSENT_MS = 5000;

export interface ProjectStatus {
  slug: string;
  configFile: string;
  /** The project's name as its server says it (`/api/health`), else the config folder's name. */
  name: string;
  state: ProcessState;
  port: number | null;
  pid: number | null;
  /** Why it is not running: the end of its output. */
  error?: string;
  logFile: string;
}

/** The port of a whole line "Scope Soup is listening on http://127.0.0.1:<port>" (the line src/main.ts prints), or null. */
export function listeningPort(line: string): number | null {
  const found = /^Scope Soup is listening on http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(line.trim());
  return found ? Number(found[1]) : null;
}

/** Whether a whole line is src/main.ts saying it stops ("upgrade: stopping."). */
export const isStoppingLine = (line: string): boolean => /^(upgrade|SIGINT|SIGTERM|quit): stopping\.$/.test(line.trim());

/**
 * What a project's process must not take from the app's environment: what names one project (its config, data folder, address,
 * host and the meta branch it writes, its machine, the server and person the item commands use). Tokens and the update check stay:
 * they are the person's, the same for every project, as they were in the person's shell before.
 */
const OWN = [
  "SCOPESOUP_CONFIG", "SCOPESOUP_DATA", "SCOPESOUP_PORT", "SCOPESOUP_HOST", "SCOPESOUP_ALLOW_LAN", "SCOPESOUP_APP_PORT", "SCOPESOUP_APP_CHILD",
  "SCOPESOUP_GITHUB_REPO", "SCOPESOUP_WRITE", "SCOPESOUP_MERGE_QUEUE", "SCOPESOUP_PIPELINES", "SCOPESOUP_POLL_SECONDS", "SCOPESOUP_MACHINE",
  "SCOPESOUP_URL", "SCOPESOUP_PERSON",
];

export function childEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) if (!OWN.includes(key) && !key.startsWith("SCOPESOUP_META_")) out[key] = value;
  return { ...out, SCOPESOUP_PORT: "0", SCOPESOUP_HOST: "127.0.0.1", SCOPESOUP_APP_CHILD: "1" };
}

interface Running {
  entry: ProjectEntry;
  name: string | null;
  state: ProcessState;
  port: number | null;
  child: ChildHandle | null;
  tail: string[];
  partial: string;
  error?: string;
  exited: Promise<void>;
  quitting: boolean;
  /** Since when the reads have not named it, or null while they do. */
  missingSince: number | null;
  /** It was quit for leaving the list. */
  delisted: boolean;
}

const TAIL_LINES = 8;

export interface Supervisor {
  /**
   * The projects as the list now names them (a listed config file that is not there is not among them): starts the new ones.
   * A project is quit, or forgotten once ended, when the reads have not named it for `ABSENT_MS`, however often they come, so a
   * config written again (deleted, then written) is not taken for offboarding. One quit for leaving the list starts again
   * when it is back on it.
   */
  sync(entries: readonly ProjectEntry[]): void;
  /** Starts one again (it ended or failed). */
  start(slug: string): boolean;
  list(): ProjectStatus[];
  portOf(slug: string): number | null;
  setName(slug: string, name: string): void;
  quit(slug: string): Promise<void>;
  quitAll(): Promise<void>;
}

export function createSupervisor(deps: SupervisorDeps, env: Record<string, string | undefined>, quitTimeoutMs = 30_000): Supervisor {
  const projects = new Map<string, Running>();
  const now = deps.now ?? Date.now;

  const dataDirOf = (entry: ProjectEntry): string => join(dirname(entry.configFile), "data");
  const logOf = (entry: ProjectEntry): string => join(dataDirOf(entry), "scopesoup.log");

  function launch(project: Running): void {
    const { entry } = project;
    project.state = "starting";
    project.port = null;
    project.tail = [];
    project.partial = "";
    project.quitting = false;
    delete project.error;
    const logFile = logOf(entry);
    let child: ChildHandle;
    try {
      child = deps.spawn(deps.spec(entry.configFile, logFile, dataDirOf(entry), childEnv(env)));
    } catch (error) {
      project.state = "failed";
      project.error = `It could not be started: ${error instanceof Error ? error.message : String(error)}`;
      project.exited = Promise.resolve();
      return;
    }
    project.child = child;
    let ended!: () => void;
    project.exited = new Promise((done) => (ended = done));
    child.onOutput((text) => {
      deps.log(logFile, text);
      const lines = (project.partial + text).split(/\r?\n/);
      project.partial = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim() === "") continue;
        project.tail = [...project.tail, line].slice(-TAIL_LINES);
        if (project.child !== child) continue;
        // A port is taken only while it starts: a later line that looks the same (an agent's text in the log) changes nothing.
        const port = project.state === "starting" ? listeningPort(line) : null;
        if (port !== null) {
          project.port = port;
          project.state = "running";
        } else if (project.state === "running" && !project.quitting && isStoppingLine(line)) {
          // An upgrade: the launcher starts the new version, which says its port again.
          project.state = "starting";
          project.port = null;
        }
      }
    });
    child.onExit((code) => {
      if (project.child !== child) return;
      project.child = null;
      project.port = null;
      if (project.quitting || code === 0) project.state = "stopped";
      else {
        project.state = "failed";
        project.error = `It ended${code === null ? "" : ` with code ${code}`}. ${project.tail.join("\n")}`.trim();
      }
      ended();
    });
  }

  function statusOf(project: Running): ProjectStatus {
    return {
      slug: project.entry.slug,
      configFile: project.entry.configFile,
      name: project.name ?? project.entry.folderName,
      state: project.state,
      port: project.port,
      pid: project.child?.pid ?? null,
      ...(project.error ? { error: project.error } : {}),
      logFile: logOf(project.entry),
    };
  }

  async function quitOne(project: Running): Promise<void> {
    const child = project.child;
    if (!child) return;
    project.quitting = true;
    project.state = "stopping";
    try {
      child.send("quit\n", true);
    } catch {
      // Its input is gone: it is ending already, or it is killed below.
    }
    const timer = deps.setTimer(() => child.kill(), quitTimeoutMs);
    await project.exited;
    timer.cancel();
  }

  return {
    sync(entries) {
      const listed = new Set(entries.map((entry) => entry.slug));
      for (const [slug, project] of projects) {
        if (listed.has(slug)) continue;
        // Off the list (offboarded), or its file gone, for a while: a running one quits, an ended one is forgotten.
        const at = now();
        project.missingSince ??= at;
        if (at - project.missingSince < ABSENT_MS) continue;
        if (project.child) {
          if (!project.quitting) {
            project.delisted = true;
            void quitOne(project);
          }
        } else projects.delete(slug);
      }
      for (const entry of entries) {
        const known = projects.get(entry.slug);
        if (known) {
          known.missingSince = null;
          // Quit for leaving the list, and back on it: it starts again once it has ended.
          if (known.delisted && !known.child) {
            known.delisted = false;
            launch(known);
          }
          continue;
        }
        const project: Running = { entry, name: null, state: "starting", port: null, child: null, tail: [], partial: "", exited: Promise.resolve(), quitting: false, missingSince: null, delisted: false };
        projects.set(entry.slug, project);
        launch(project);
      }
    },
    start(slug) {
      const project = projects.get(slug);
      if (!project || project.child) return false;
      launch(project);
      return true;
    },
    list: () => [...projects.values()].map(statusOf),
    portOf: (slug) => projects.get(slug)?.port ?? null,
    setName(slug, name) {
      const project = projects.get(slug);
      if (project && name.trim() !== "") project.name = name.trim();
    },
    async quit(slug) {
      const project = projects.get(slug);
      if (project) await quitOne(project);
    },
    async quitAll() {
      await Promise.all([...projects.values()].map(quitOne));
    },
  };
}
