// `scopesoup app`: Scope Soup's app (decision 174), started by `scopesoup open` in the background. It listens on
// http://127.0.0.1:4310 (SCOPESOUP_APP_PORT changes it, for tests), then runs every project on this machine's list
// (`configs.json` in Scope Soup's home) in a process of its own, reads the list again every few seconds and starts the
// projects that are new on it (a project onboarded from the "+" tab). Quit (the app's menu, `scopesoup stop`, Ctrl-C) quits
// every project, then the app. Closing the app's window does not: the work goes on.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installHome } from "../config/locate.ts";
import { launcherIn, serverSpec } from "../open.ts";
import { makeShortcuts, manifestConfigs, removeStartup, startupFile } from "../shortcut.ts";
import { homeOf, markInUse, unmarkInUse } from "../upgrade/home.ts";
import { versionOf } from "../upgrade/version.ts";
import { listedProjects, projectEntry } from "./projects.ts";
import type { ProjectEntry } from "./projects.ts";
import { createAppServer, learnNames } from "./server.ts";
import type { StartupPort } from "./server.ts";
import { createSupervisor } from "./supervisor.ts";
import { readAppSettings, writeAppSettings } from "./settings.ts";
import { startTray, trayDir, trayUnavailable } from "./tray.ts";
import { openWindow } from "./window.ts";
import type { ChildHandle } from "./supervisor.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const env = process.env;
const home = installHome(env);

/** Spawns a project's process with pipes: its input carries "quit", its output goes to the log. */
function spawnChild(spec: { command: string; args: string[]; cwd: string; env: Record<string, string | undefined> }): ChildHandle {
  mkdirSync(spec.cwd, { recursive: true });
  // On POSIX each project leads its own process group, so a forced kill ends what it started too; Windows has taskkill /T.
  const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env as NodeJS.ProcessEnv, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => undefined);
  const exits: ((code: number | null) => void)[] = [];
  let exited = false;
  let exitCode: number | null = null;
  const finish = (code: number | null) => {
    if (exited) return;
    exited = true;
    exitCode = code;
    for (const listener of exits) listener(code);
  };
  child.on("exit", (code) => finish(code));
  child.on("error", () => finish(null));
  return {
    pid: child.pid,
    onOutput(listener) {
      child.stdout.setEncoding("utf8").on("data", listener);
      child.stderr.setEncoding("utf8").on("data", listener);
    },
    onExit(listener) {
      if (exited) listener(exitCode);
      else exits.push(listener);
    },
    send(text, end) {
      child.stdin.write(text);
      if (end) child.stdin.end();
    },
    kill() {
      if (child.pid === undefined || exited) return;
      // Its own process id, and what it started (the launcher's node).
      if (process.platform === "win32") spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
      else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    },
  };
}

const supervisor = createSupervisor({
  spawn: spawnChild,
  log: (file, text) => {
    try {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, text);
    } catch {
      // The log is for a person reading it later; a failure to write it stops nothing.
    }
  },
  spec: (configFile, logFile, dataDir, childEnv) => serverSpec(home, process.platform, configFile, logFile, dataDir, childEnv),
  setTimer: (run, ms) => {
    const timer = setTimeout(run, ms);
    return { cancel: () => clearTimeout(timer) };
  },
}, env);

/** Configs `scopesoup open` was run for that are not on the list: run while the app runs. */
const extras: string[] = [];
// An unreadable list (being written, broken) changes nothing this round.
const refresh = (): void => {
  const listed = listedProjects(home, extras);
  if (listed) supervisor.sync(listed);
};

/**
 * Run on startup: the Startup folder's shortcut, on Windows with a launcher. The folder is the user's own,
 * %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup, worked out once without asking PowerShell, so the status the
 * page asks every few seconds never waits.
 */
const startupFolder = env.APPDATA ? join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Startup") : null;
const startup: StartupPort = {
  unavailable: () => {
    if (process.platform !== "win32") return "Run on startup is only made on Windows so far.";
    if (!launcherIn(home, process.platform)) return "Run on startup needs an installed Scope Soup (a development checkout has no launcher).";
    if (!startupFolder) return "Run on startup needs the APPDATA folder, and this environment names none.";
    return null;
  },
  isOn: () => startupFolder !== null && startup.unavailable() === null && existsSync(startupFile(startupFolder)),
  set: (on) => {
    if (!startupFolder) return { ok: false, error: "There is no APPDATA folder." };
    try {
      if (!on) {
        removeStartup(startupFolder);
        return { ok: true };
      }
      const made = makeShortcuts({ places: ["Startup"], home, platform: process.platform, folders: { Startup: startupFolder }, configFiles: manifestConfigs(home, null) });
      return made.ok ? { ok: true } : made;
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
};

let quitting = false;
const app = createAppServer({
  supervisor,
  version: versionOf(root),
  ...(existsSync(join(root, "web", "dist")) ? { staticDir: join(root, "web", "dist") } : {}),
  port: env.SCOPESOUP_APP_PORT !== undefined && env.SCOPESOUP_APP_PORT !== "" ? Number(env.SCOPESOUP_APP_PORT) : 4310,
  refresh,
  addProject: (configFile) => {
    const entry = projectEntry(configFile);
    if (!(listedProjects(home, extras) ?? []).some((each) => each.slug === entry.slug)) extras.push(entry.configFile);
    refresh();
    supervisor.start(entry.slug);
    return entry;
  },
  startup,
  tray: {
    unavailable: () => trayUnavailable(home, env, process.platform),
    isOn: () => trayWanted(),
    set: (on) => {
      if (!home) return { ok: false, error: "There is no Scope Soup home to keep the setting in." };
      writeAppSettings(home, { tray: on });
      void applyTray();
      return { ok: true };
    },
  },
  openWindow: () => void openWindow(appUrl, env, process.platform),
  onQuit: () => void quit("quit"),
});

/** The tray icon as the settings want it: started (compiled the first time) when on; when off, ended and its folder deleted. */
const trayWanted = (): boolean => home !== null && readAppSettings(home).tray && trayUnavailable(home, env, process.platform) === null;
let tray: { stop(): Promise<void> } | null = null;
let trayBusy = false;
let trayWhy = "";
async function applyTray(): Promise<void> {
  if (trayBusy || quitting || !appUrl || !home) return;
  trayBusy = true;
  try {
    const wanted = trayWanted();
    if (wanted && !tray) {
      const started = await startTray(appUrl, home, env, process.platform);
      if ("why" in started) {
        if (started.why !== trayWhy) console.log(`No tray icon: ${started.why}.`);
        trayWhy = started.why;
      } else if (quitting) await started.stop();
      else {
        tray = started;
        trayWhy = "";
        console.log("The tray icon is on.");
      }
    } else if (!wanted) {
      if (tray) {
        await tray.stop();
        tray = null;
        console.log("The tray icon is off.");
      }
      if (existsSync(trayDir(home))) rmSync(trayDir(home), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  } catch (error) {
    console.log(`The tray icon: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    trayBusy = false;
  }
}

async function quit(why: string): Promise<void> {
  if (quitting) return;
  quitting = true;
  console.log(`${why}: quitting every project, then the app.`);
  clearInterval(timer);
  await supervisor.quitAll();
  await tray?.stop();
  await app.stop();
  if (releaseHome) unmarkInUse(releaseHome);
  console.log("Scope Soup's app stopped.");
  process.exit(0);
}

let timer: NodeJS.Timeout | undefined;
let appUrl = "";
try {
  const where = await app.start();
  console.log(`Scope Soup's app ${versionOf(root)} is listening on ${where.url}${home ? `, projects from ${join(home, "configs.json")}` : " (a development checkout: no list of projects)"}.`);
  appUrl = where.url;
} catch (error) {
  console.error(`Scope Soup's app could not listen: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
// This version's folder stays while the app runs, whatever a project's upgrade cleans up.
const releaseHome = homeOf(root);
if (releaseHome) markInUse(releaseHome, basename(root));
refresh();
timer = setInterval(() => {
  refresh();
  learnNames(supervisor);
  void applyTray();
}, 3000);
// After the projects are started: neither they nor `scopesoup open` wait for a tray being compiled.
void applyTray();
process.on("SIGINT", () => void quit("SIGINT"));
process.on("SIGTERM", () => void quit("SIGTERM"));
