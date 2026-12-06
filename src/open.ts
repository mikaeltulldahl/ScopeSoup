// `scopesoup open`: opens Scope Soup's app (decision 174), one address on this computer for every project: a tab per project.
// When the app does not answer it is started in the background (no console window on Windows, output in `app.log` in Scope
// Soup's home), and the command waits until it answers. Run in a project's repository (a clone or a worktree), it finds this
// machine's config (findConfig), has the app run that project (the app runs every project on this machine's list anyway, and
// takes a config that is not on it while it runs) and opens the app on that project's tab, never on another project's. Run
// anywhere else, it opens the app as it is. `--background` starts the app and opens no window: the Startup shortcut runs it.
// The app's address is http://127.0.0.1:4310 (SCOPESOUP_APP_PORT changes it, for tests); each project's own server is on a port
// the system picks.

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openWindow } from "./app/window.ts";
import { findConfig, installHome } from "./config/locate.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE_FLAGS = "--disable-warning=ExperimentalWarning";

/** The app's port when SCOPESOUP_APP_PORT does not say another. */
export const APP_PORT = 4310;

/** How a server is started in the background. */
export interface ServerSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  /** Where its output goes. */
  logFile: string;
}

/** What answers on the app's address: the app, something else, or nothing. */
export type AppAnswer = "app" | "other" | "none";

/** What `openApp` does to the machine, so a test can fake each. */
export interface OpenDeps {
  ask(url: string): Promise<AppAnswer>;
  /** Has the app run the project of `configFile`; its slug (`/p/<slug>/`), or an error. */
  addProject(url: string, configFile: string): Promise<{ slug: string } | { error: string }>;
  spawnServer(spec: ServerSpec): void;
  /** Shows the app at `page` (its address, with `#/<slug>` for a project's tab): the app opens its window, the installed app's when there is one. */
  show(page: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface OpenOptions {
  /** The folder the command runs in. */
  cwd: string;
  env: Record<string, string | undefined>;
  /** Scope Soup's home; null for a development checkout. */
  home: string | null;
  platform: NodeJS.Platform;
  /** Start the app, open no window. */
  background?: boolean;
  /** How long to wait for the app after starting it. */
  timeoutMs?: number;
}

export type OpenResult = { ok: true; url: string; started: boolean; logFile: string; note?: string } | { ok: false; error: string };

/** The app's address. */
export function appUrl(env: Record<string, string | undefined>): string {
  return `http://127.0.0.1:${Number(env.SCOPESOUP_APP_PORT) || APP_PORT}`;
}

/** The launcher in Scope Soup's home, when there is one: it restarts Scope Soup after an upgrade. */
export function launcherIn(home: string | null, platform: NodeJS.Platform): string | null {
  if (!home) return null;
  const file = join(home, "bin", platform === "win32" ? "scopesoup.cmd" : "scopesoup");
  return existsSync(file) ? file : null;
}

/** How `scopesoup <command>` is run in the background: through the launcher, or this checkout's file for it. */
function commandSpec(home: string | null, platform: NodeJS.Platform, command: "start" | "app", devFile: string, cwd: string, env: Record<string, string | undefined>, logFile: string): ServerSpec {
  const launcher = launcherIn(home, platform);
  if (launcher) {
    return platform === "win32"
      ? { command: "cmd.exe", args: ["/d", "/c", launcher, command], cwd, env, logFile }
      : { command: "sh", args: [launcher, command], cwd, env, logFile };
  }
  return { command: process.execPath, args: [NODE_FLAGS, join(ROOT, devFile)], cwd, env, logFile };
}

/** How one project's server is started (by the app): `scopesoup start` with its config and data folder. */
export function serverSpec(home: string | null, platform: NodeJS.Platform, configFile: string, logFile: string, dataDir: string, env: Record<string, string | undefined>): ServerSpec {
  return commandSpec(home, platform, "start", join("src", "main.ts"), dirname(configFile), { ...env, SCOPESOUP_CONFIG: configFile, SCOPESOUP_DATA: dataDir }, logFile);
}

/** Where the app's output goes: `app.log` in Scope Soup's home, or in the temporary folder for a checkout. */
export const appLogFile = (home: string | null): string => join(home ?? tmpdir(), home ? "app.log" : "scopesoup-app.log");

/** How the app is started. */
export function appSpec(options: OpenOptions): ServerSpec {
  return commandSpec(options.home, options.platform, "app", join("src", "app", "main.ts"), options.home ?? ROOT, options.env, appLogFile(options.home));
}

export async function openApp(options: OpenOptions, deps: OpenDeps): Promise<OpenResult> {
  const url = appUrl(options.env);
  const logFile = appLogFile(options.home);
  let started = false;
  let answer = await deps.ask(url);
  if (answer === "other") return { ok: false, error: `Something other than Scope Soup's app answers on ${url} (a \`scopesoup start\` from before?). Stop it, then run \`scopesoup open\` again.` };
  if (answer === "none") {
    deps.spawnServer(appSpec(options));
    started = true;
    const timeout = options.timeoutMs ?? 60_000;
    const deadline = deps.now() + timeout;
    while (answer !== "app" && deps.now() < deadline) {
      await deps.sleep(300);
      answer = await deps.ask(url);
    }
    if (answer !== "app") return { ok: false, error: `Scope Soup's app was started but did not answer on ${url} within ${Math.round(timeout / 1000)} seconds. See ${logFile}.` };
  }
  const found = findConfig({ env: options.env, cwd: options.cwd, home: options.home });
  let slug: string | null = null;
  let note: string | undefined;
  if (found.ok) {
    const added = await deps.addProject(url, found.file);
    if ("error" in added) return { ok: false, error: added.error };
    slug = added.slug;
  } else if (found.error.includes("No config this machine knows") || found.error.includes("More than one")) {
    note = found.error;
  }
  const page = slug ? `${url}/#/${slug}` : `${url}/`;
  if (!options.background) await deps.show(page);
  return { ok: true, url: page, started, logFile, ...(note ? { note } : {}) };
}

function request(url: string, method: "GET" | "POST", body?: unknown): Promise<{ status: number; text: string } | null> {
  return new Promise((done) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const sent = http.request(url, { method, timeout: 5000, headers: data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {} }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => done({ status: response.statusCode ?? 500, text: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", () => done(null));
    });
    sent.on("timeout", () => sent.destroy());
    sent.on("error", () => done(null));
    sent.end(data);
  });
}

/** Asks the app's status; what answers there. */
export async function askApp(url: string): Promise<AppAnswer> {
  const got = await request(`${url}/app/api/status`, "GET");
  if (!got) return "none";
  try {
    return (JSON.parse(got.text) as { app?: unknown }).app === "scopesoup" ? "app" : "other";
  } catch {
    return "other";
  }
}

/** Asks the app to quit every project and itself. False when it did not answer. */
export async function quitApp(url: string): Promise<boolean> {
  const got = await request(`${url}/app/api/quit`, "POST", {});
  return got !== null && got.status < 400;
}

/** The real thing: HTTP, a detached background process, the default browser. */
export const realDeps: OpenDeps = {
  ask: askApp,
  addProject: async (url, configFile) => {
    const got = await request(`${url}/app/api/open`, "POST", { config: configFile });
    if (!got) return { error: `Scope Soup's app stopped answering on ${url}.` };
    try {
      const body = JSON.parse(got.text) as { slug?: unknown; error?: { message?: unknown } };
      if (got.status < 400 && typeof body.slug === "string") return { slug: body.slug };
      return { error: typeof body.error?.message === "string" ? body.error.message : `The app answered ${got.status}.` };
    } catch {
      return { error: `The app answered ${got.status}.` };
    }
  },
  spawnServer: (spec) => {
    mkdirSync(dirname(spec.logFile), { recursive: true });
    const log = openSync(spec.logFile, "a");
    try {
      const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env as NodeJS.ProcessEnv, detached: true, windowsHide: true, stdio: ["ignore", log, log] });
      child.on("error", () => undefined);
      child.unref();
    } finally {
      closeSync(log);
    }
  },
  // The app opens the window (src/app/window.ts) and switches to the tab; an app that does not answer: a browser tab here.
  show: async (page) => {
    const url = new URL(page);
    const slug = /^#\/([a-z0-9-]{1,64})$/.exec(url.hash)?.[1] ?? null;
    const got = await request(`${url.origin}/app/api/show`, "POST", slug ? { slug } : {});
    if (got && got.status < 400) return;
    openWindow(page, process.env, process.platform);
  },
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  now: () => Date.now(),
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--background")) {
    console.error("Usage: scopesoup open [--background]");
    process.exitCode = 2;
  } else {
    const result = await openApp({ cwd: process.env.INIT_CWD ?? process.cwd(), env: process.env, home: installHome(), platform: process.platform, background: args.includes("--background") }, realDeps);
    if (result.ok) {
      if (result.note) console.log(result.note);
      console.log(`${result.started ? `Started Scope Soup (log: ${result.logFile})` : "Scope Soup is running"}${args.includes("--background") ? "" : `: opened ${result.url}`}.`);
    } else {
      console.error(result.error);
      process.exitCode = 1;
    }
  }
}
