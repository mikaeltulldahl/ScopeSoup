// What differs between Windows and the POSIX systems (Linux, macOS), in one place: the rest of the code asks these
// functions instead of checking `process.platform` itself. Windows is the system Scope Soup is made on; Linux and macOS
// are experimental (docs/RUNNING.md, "Linux and macOS"). What only Windows has (the tray, the shortcuts, the .exe, the
// PowerShell process listing) stays in its own module and says there that it is Windows only.
//
// It sits under src/hosts because a host may import only hosts, ports and model (src/core/boundaries.test.ts); the rest of
// the code imports it from here, as it does src/hosts/processTree.ts. No I/O at import.

import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path, { delimiter, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

type Env = Readonly<Record<string, string | undefined>>;
export type Platform = NodeJS.Platform;

/** Windows, the system Scope Soup is made on; everything else is treated as POSIX. */
export const isWindows = (platform: Platform = process.platform): boolean => platform === "win32";

/**
 * The path functions of `platform`: Node's own on this system, Windows' or POSIX's when asked about the other one (tests
 * give Windows paths on Linux and the other way round).
 */
export function pathFor(platform: Platform = process.platform): typeof path {
  if (platform === process.platform || isWindows(platform) === isWindows()) return path;
  return isWindows(platform) ? win32 : posix;
}

/** A path as the OS compares it: case-insensitive on Windows (with backslashes), as it is elsewhere. */
export function pathKey(file: string, platform: Platform = process.platform): string {
  const full = pathFor(platform).resolve(file);
  return isWindows(platform) ? full.replace(/\//g, "\\").toLowerCase() : full;
}

/**
 * The folder proposed for Scope Soup's home when a person picks none: the person's own data folder, no admin rights needed.
 * Windows `%LOCALAPPDATA%\ScopeSoup` (what the .exe proposes, src/exe/setup.ts), macOS `~/Library/Application Support/ScopeSoup`,
 * elsewhere `$XDG_DATA_HOME/scopesoup` or `~/.local/share/scopesoup`. Null when the environment names no such folder.
 */
export function defaultHome(env: Env = process.env, platform: Platform = process.platform): string | null {
  if (isWindows(platform)) {
    const local = env.LOCALAPPDATA?.trim() || (env.USERPROFILE?.trim() ? win32.join(env.USERPROFILE.trim(), "AppData", "Local") : "");
    return local ? win32.join(local, "ScopeSoup") : null;
  }
  const home = env.HOME?.trim() || homedir();
  if (platform === "darwin") return home ? posix.join(home, "Library", "Application Support", "ScopeSoup") : null;
  // The XDG specification ignores a relative XDG_DATA_HOME.
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg && posix.isAbsolute(xdg)) return posix.join(xdg, "scopesoup");
  return home ? posix.join(home, ".local", "share", "scopesoup") : null;
}

/** The launcher's file name in `<home>/bin` (src/upgrade/home.ts writes both). */
export const launcherName = (platform: Platform = process.platform): string => (isWindows(platform) ? "scopesoup.cmd" : "scopesoup");

/** A program and its arguments, started without a shell of Node's. */
export interface Command {
  command: string;
  args: string[];
  /** Windows: pass the arguments as they are (cmd.exe's own quoting). */
  verbatim?: boolean;
}

/** How a script file is run (the launcher): through cmd.exe on Windows, /bin/sh elsewhere (no execute bit needed). */
export function scriptCommand(script: string, args: readonly string[], platform: Platform = process.platform): Command {
  return isWindows(platform) ? { command: "cmd.exe", args: ["/d", "/c", script, ...args] } : { command: "/bin/sh", args: [script, ...args] };
}

/** A command line run by the system's shell: `cmd.exe /d /s /c "<line>"` on Windows, `/bin/sh -c <line>` elsewhere. */
export function shellCommand(line: string, env: Env = process.env, platform: Platform = process.platform): Command {
  return isWindows(platform) ? { command: env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true } : { command: "/bin/sh", args: ["-c", line] };
}

/** How a URL is opened in the default browser. */
export function urlOpener(url: string, platform: Platform = process.platform): Command {
  if (isWindows(platform)) return { command: "cmd.exe", args: ["/d", "/c", "start", "", url] };
  return { command: platform === "darwin" ? "open" : "xdg-open", args: [url] };
}

/** The file manager's program: Explorer, Finder (`open`), or `xdg-open`. */
export function fileManager(platform: Platform = process.platform): string {
  if (isWindows(platform)) return "explorer.exe";
  return platform === "darwin" ? "open" : "xdg-open";
}

/**
 * Whether a child is spawned as the leader of its own process group, so that the group can be signalled as a whole
 * (`endGroup`). POSIX only: on Windows `detached` opens a console, and a tree is ended by src/hosts/processTree.ts.
 */
export const ownProcessGroup = (platform: Platform = process.platform): boolean => !isWindows(platform);

/** Sends a signal to a process group (`-pid`), or to the process alone when it leads none. False when neither exists. */
function signalGroup(pid: number, signal: NodeJS.Signals, kill: typeof process.kill): boolean {
  try {
    kill(-pid, signal);
    return true;
  } catch {
    try {
      kill(pid, signal);
      return true;
    } catch {
      return false; // Already gone.
    }
  }
}

/** How long a process group has between SIGTERM and SIGKILL. */
export const GROUP_GRACE_MS = 5000;

/**
 * Ends a POSIX process group that `pid` leads (spawned with `ownProcessGroup`): SIGTERM, then SIGKILL after `graceMs`
 * for whatever is left (0: SIGKILL at once). Never throws.
 */
export function endGroup(pid: number, graceMs: number = GROUP_GRACE_MS, kill: typeof process.kill = process.kill.bind(process)): void {
  if (graceMs <= 0) {
    signalGroup(pid, "SIGKILL", kill);
    return;
  }
  if (!signalGroup(pid, "SIGTERM", kill)) return;
  setTimeout(() => signalGroup(pid, "SIGKILL", kill), graceMs).unref();
}

/** Whether a bare program name is on PATH (with PATHEXT on Windows only). For a name with a folder, whether that file exists. */
export function onPath(name: string, env: Env = process.env, platform: Platform = process.platform): boolean {
  const isFile = (path: string): boolean => {
    try {
      return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
    } catch {
      return false;
    }
  };
  if (/[\\/]/.test(name)) return isFile(name);
  // PATH is this machine's: split and joined the way this system does (`:` on Linux and macOS); `platform` picks PATHEXT.
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const extensions = isWindows(platform) ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  return dirs.some((dir) => extensions.some((ext) => isFile(join(dir, name + ext)) || (ext !== ext.toLowerCase() && isFile(join(dir, name + ext.toLowerCase())))));
}

/** A keep-awake holder: in force once it started (`spawn`), or once it printed `held`. */
export type KeepAwakeCommand = Command & { ready: "spawn" | "held" };

/**
 * The POSIX keep-awake holder: a process that keeps the machine from sleeping while it runs.
 * macOS: `caffeinate -i -w <pid>` (idle sleep is refused until it is ended or Scope Soup's process is gone), in force once it started.
 * Linux: `systemd-inhibit` holding a sleep and idle lock around a shell that says `held` and then waits for its input to close,
 * so it ends with Scope Soup too. `{ unavailable }` says why there is none (Windows has its own, src/orchestrator/keepAwake.ts).
 */
export function posixKeepAwake(pid: number, platform: Platform = process.platform, found: (name: string) => boolean = (name) => onPath(name)): KeepAwakeCommand | { unavailable: string } {
  if (isWindows(platform)) return { unavailable: "Windows keeps the machine awake through PowerShell" };
  if (platform === "darwin") {
    return found("caffeinate") ? { command: "caffeinate", args: ["-i", "-w", String(pid)], ready: "spawn" } : { unavailable: "there is no caffeinate on this Mac" };
  }
  if (!found("systemd-inhibit")) return { unavailable: "there is no systemd-inhibit on this machine, so it may go to sleep while Scope Soup has work" };
  return {
    command: "systemd-inhibit",
    args: ["--what=sleep:idle", "--who=Scope Soup", "--why=Sessions run or work is waiting", "--mode=block", "/bin/sh", "-c", "echo held; exec cat >/dev/null"],
    ready: "held",
  };
}

/**
 * Whether the module at `url` (its `import.meta.url`) is the program Node was started with. Both sides are real paths: Node
 * gives a module's URL with links followed, and the command line may name the file through a link (macOS's /var is
 * /private/var; a home under a linked folder), or in a Windows 8.3 short form.
 */
export function isMain(url: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  const real = (file: string): string => {
    try {
      return realpathSync.native(file);
    } catch {
      return resolve(file);
    }
  };
  return pathKey(real(resolve(argv1))) === pathKey(real(fileURLToPath(url)));
}
