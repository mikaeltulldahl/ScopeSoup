// `scopesoup shortcut`: the app's shortcuts on Windows (decision 174). It writes "Start Scope Soup" (.lnk, through PowerShell's
// WScript.Shell, no admin) in the person's own Start menu Programs folder, with --desktop on the Desktop too: each runs
// `scopesoup open` (src/open.ts), which starts the app if it is not running and opens it. --startup writes "Scope Soup at login"
// in the Startup folder, which runs `scopesoup open --background` at login (the app starts, no window opens); --no-startup
// deletes it. Each goes through the launcher in Scope Soup's home, so it works without the PATH. Every shortcut goes on the
// manifest of each project on this machine's list (a "folder" entry naming the file); offboarding lists it, and deletes it
// with the last project on the list (the shortcuts serve every project).
// The app's menu turns Run on startup on and off the same way (src/app/server.ts). --tray / --no-tray turn the app's tray icon
// on or off (src/app/settings.ts); alone they make no shortcut.
//
//   scopesoup shortcut [--desktop] [--startup | --no-startup] [--tray | --no-tray] [--config <file>]

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findConfig, installHome, knownConfigs } from "./config/locate.ts";
import { recordInManifest } from "./config/manifest.ts";
import { writeAppSettings } from "./app/settings.ts";
import { launcherIn } from "./open.ts";
import { isWindows } from "./hosts/platform.ts";

export type Place = "Programs" | "Desktop" | "Startup";

export const SHORTCUT_NAMES: Record<Place, string> = { Programs: "Start Scope Soup", Desktop: "Start Scope Soup", Startup: "Scope Soup at login" };
const PLACE_WORDS: Record<Place, string> = { Programs: "Start menu", Desktop: "desktop", Startup: "Startup folder, starts Scope Soup at login" };

export interface ShortcutOptions {
  places: Place[];
  home: string | null;
  platform: NodeJS.Platform;
  /** Folders to write in instead of the person's own (tests write in a temporary folder). */
  folders?: Partial<Record<Place, string>>;
  /** The configs whose manifests list the shortcuts. */
  configFiles: readonly string[];
}

/** PowerShell runs `script` with `env` added and returns what it printed. A test fakes it. */
export type RunPowerShell = (script: string, env: Record<string, string>) => string;

export const realPowerShell: RunPowerShell = (script, env) =>
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { encoding: "utf8", env: { ...process.env, ...env }, windowsHide: true, timeout: 60_000 });

/** Writes one shortcut and prints its path. The parameters come as variables, never in the text. */
export const SHORTCUT_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$shell = New-Object -ComObject WScript.Shell",
  "$folder = $env:SS_FOLDER",
  "if (-not $folder) { $folder = [Environment]::GetFolderPath($env:SS_PLACE) }",
  "$link = $shell.CreateShortcut((Join-Path $folder ($env:SS_NAME + '.lnk')))",
  "$link.TargetPath = $env:SS_TARGET",
  "$link.Arguments = $env:SS_ARGS",
  "$link.WorkingDirectory = $env:SS_WORKDIR",
  "$link.WindowStyle = 7",
  "$link.Description = $env:SS_DESCRIPTION",
  "$link.Save()",
  "Write-Output $link.FullName",
].join("\n");

/** Prints the person's own folder for `SS_PLACE`. */
export const FOLDER_SCRIPT = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\nWrite-Output ([Environment]::GetFolderPath($env:SS_PLACE))";

/** The folder of `place`: the one given, else the person's own as Windows names it. */
export function folderOf(place: Place, run: RunPowerShell = realPowerShell, folders: Partial<Record<Place, string>> = {}): string {
  return folders[place] ?? run(FOLDER_SCRIPT, { SS_PLACE: place }).trim();
}

/** How the manifest names the app's shortcuts: offboarding keeps them while other projects are on the list. */
export const APP_SHORTCUT = "Scope Soup's shortcut";
export const isAppShortcut = (what: string): boolean => what.startsWith(APP_SHORTCUT);

/**
 * Where the app's shortcuts may be, worked out without PowerShell: the Start menu's Programs and Startup folders, and the
 * desktop (also under OneDrive). For the last offboarding, which looks for them by name.
 */
export function shortcutFolders(env: Record<string, string | undefined>, platform: NodeJS.Platform): string[] {
  if (!isWindows(platform)) return [];
  const programs = env.APPDATA ? join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs") : null;
  return [
    ...(programs ? [programs, join(programs, "Startup")] : []),
    ...(env.USERPROFILE ? [join(env.USERPROFILE, "Desktop")] : []),
    ...(env.OneDrive ? [join(env.OneDrive, "Desktop")] : []),
  ];
}

/** What every one of the app's shortcuts runs: the launcher in Scope Soup's home (`bin\\scopesoup.cmd`). */
export const LAUNCHER_TAIL = "bin\\scopesoup.cmd";

/** Whether a .lnk file's bytes run Scope Soup's launcher (its path in UTF-16 or plain bytes, either case). */
export function runsLauncher(bytes: Buffer): boolean {
  const lower = LAUNCHER_TAIL.toLowerCase();
  const text = (bytes.toString("latin1") + "\n" + bytes.toString("utf16le") + "\n" + bytes.subarray(1).toString("utf16le")).toLowerCase();
  return text.includes(lower);
}

/** The app's shortcut files in `folders`: found by their names, and only those that run Scope Soup's launcher. */
export function appShortcutsIn(folders: readonly string[], read: (path: string) => Buffer | null = readIfThere): { path: string; what: string }[] {
  const names = [...new Set(Object.values(SHORTCUT_NAMES))];
  return folders.flatMap((folder) =>
    names
      .map((name) => join(folder, `${name}.lnk`))
      .filter((path) => {
        const bytes = read(path);
        return bytes !== null && runsLauncher(bytes);
      })
      .map((path) => ({ path, what: `${APP_SHORTCUT} (found by its name)` })),
  );
}

function readIfThere(path: string): Buffer | null {
  try {
    return existsSync(path) ? readFileSync(path) : null;
  } catch {
    return null;
  }
}

/** The Startup shortcut's file in `folder`. */
export const startupFile = (folder: string): string => join(folder, `${SHORTCUT_NAMES.Startup}.lnk`);

export type ShortcutResult = { ok: true; files: { place: Place; file: string }[] } | { ok: false; error: string };

export function makeShortcuts(options: ShortcutOptions, run: RunPowerShell = realPowerShell): ShortcutResult {
  if (!isWindows(options.platform)) return { ok: false, error: "Shortcuts are not supported on this system yet. Run `scopesoup open`." };
  const launcher = launcherIn(options.home, options.platform);
  if (!launcher || !options.home) return { ok: false, error: "There is no launcher in Scope Soup's home (bin/scopesoup.cmd). Run `setup-home` from the release first." };
  const files: { place: Place; file: string }[] = [];
  for (const place of options.places) {
    const out = run(SHORTCUT_SCRIPT, {
      SS_PLACE: place,
      SS_FOLDER: options.folders?.[place] ?? "",
      SS_NAME: SHORTCUT_NAMES[place],
      SS_TARGET: launcher,
      SS_ARGS: place === "Startup" ? "open --background" : "open",
      SS_WORKDIR: options.home,
      SS_DESCRIPTION: place === "Startup" ? "Starts Scope Soup in the background at login" : "Starts Scope Soup if it is not running and opens it",
    });
    const file = out.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "");
    if (!file) return { ok: false, error: `PowerShell made no ${PLACE_WORDS[place]} shortcut: ${out.trim()}` };
    files.push({ place, file });
  }
  for (const configFile of options.configFiles) {
    recordInManifest(configFile, files.map(({ place, file }) => ({ kind: "folder" as const, path: file, what: `${APP_SHORTCUT} (${PLACE_WORDS[place]})` })), "shortcut");
  }
  return { ok: true, files };
}

/** Deletes the Startup shortcut in `folder`. Returns whether there was one. */
export function removeStartup(folder: string): boolean {
  const file = startupFile(folder);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

/** The configs whose manifests list the app's shortcuts: every project on this machine's list, and the one given. */
export function manifestConfigs(home: string | null, given: string | null): string[] {
  const all = [...(home ? knownConfigs(home) : []), ...(given ? [given] : [])];
  return all.filter((file, index) => all.findIndex((other) => resolve(other).toLowerCase() === resolve(file).toLowerCase()) === index);
}

const USAGE = "Usage: scopesoup shortcut [--desktop] [--startup | --no-startup] [--tray | --no-tray] [--config <scopesoup.config.json>]";

interface Parsed { config?: string; desktop: boolean; startup: boolean | null; tray: boolean | null }

export function parseArgs(args: string[]): Parsed | null {
  const out: Parsed = { desktop: false, startup: null, tray: null };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--desktop") out.desktop = true;
    else if (arg === "--startup" && out.startup !== false) out.startup = true;
    else if (arg === "--no-startup" && out.startup !== true) out.startup = false;
    else if (arg === "--tray" && out.tray !== false) out.tray = true;
    else if (arg === "--no-tray" && out.tray !== true) out.tray = false;
    else if (arg === "--config" && args[i + 1] !== undefined) out.config = args[++i]!;
    else return null;
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed) {
    console.error(USAGE);
    process.exitCode = 2;
  } else if (!isWindows()) {
    // Not an error: there is nothing to make here.
    console.log("The shortcuts, Run on startup and the tray icon are made on Windows only. Start Scope Soup with `scopesoup open`.");
  } else {
    const cwd = process.env.INIT_CWD ?? process.cwd();
    const home = installHome();
    const found = parsed.config ? findConfig({ given: parsed.config, cwd }) : null;
    // The tray icon is the app's setting (src/app/settings.ts): the app applies it within seconds when it runs.
    if (parsed.tray !== null) {
      if (!home) console.error("The tray icon needs an installed Scope Soup (a development checkout has no home).");
      else {
        writeAppSettings(home, { tray: parsed.tray });
        console.log(parsed.tray ? "The tray icon is on: Scope Soup's app compiles it with Windows' own C# compiler and shows it." : "The tray icon is off: Scope Soup's app ends it and deletes it.");
      }
    }
    // --tray or --no-tray alone makes no shortcut.
    const trayOnly = parsed.tray !== null && !parsed.desktop && parsed.startup === null;
    if (trayOnly) process.exit(home ? 0 : 1);
    const places: Place[] = ["Programs", ...(parsed.desktop ? ["Desktop" as const] : []), ...(parsed.startup ? ["Startup" as const] : [])];
    const result = makeShortcuts({ places, home, platform: process.platform, configFiles: manifestConfigs(home, found?.ok ? found.file : null) });
    if (result.ok) {
      for (const { place, file } of result.files) console.log(`Made ${file} (${PLACE_WORDS[place]}). Offboarding removes it.`);
      if (parsed.startup === false) {
        const removed = removeStartup(folderOf("Startup"));
        console.log(removed ? "Run on startup is off." : "Run on startup was off.");
      }
    } else {
      console.error(result.error);
      process.exitCode = 1;
    }
  }
}
