// The app's tray icon on Windows (#382), off unless the person turns it on: a small WinForms program
// (src/app/tray/ScopeSoupTray.cs) with Open Scope Soup, Run on startup and Quit Scope Soup. When turned on it is compiled with
// the C# compiler of .NET Framework 4.x that is part of Windows (no admin, nothing to install) into `tray/` in Scope Soup's home,
// once per version of its source. The app starts it with itself and ends it, by its own process id, when it quits or the tray
// is turned off (which also deletes `tray/`); the tray also ends when the app's process is gone. Without csc.exe, on another
// system, or with SCOPESOUP_TRAY=off there is no tray.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { iconRgba } from "./icon.ts";
import { isWindows } from "../hosts/platform.ts";

export const TRAY_SOURCE = join(dirname(fileURLToPath(import.meta.url)), "tray", "ScopeSoupTray.cs");

/** The C# compiler of .NET Framework 4.x, when Windows has it. */
export function cscPath(env: Record<string, string | undefined>, platform: NodeJS.Platform, exists: (path: string) => boolean = existsSync): string | null {
  if (!isWindows(platform)) return null;
  const windows = env.WINDIR ?? env.SystemRoot ?? "C:\\Windows";
  for (const framework of ["Framework64", "Framework"]) {
    const csc = win32.join(windows, "Microsoft.NET", framework, "v4.0.30319", "csc.exe");
    if (exists(csc)) return csc;
  }
  return null;
}

/** An .ico of the icon at `size` pixels (at most 255), as a 32-bit bitmap: what every Windows and .NET Framework reads. */
export function icoOf(size: number): Buffer {
  const rgba = iconRgba(size);
  const maskRow = Math.ceil(size / 32) * 4;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // the colours and the mask, one above the other
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  const colours = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const from = (y * size + x) * 4;
      const to = ((size - 1 - y) * size + x) * 4; // bottom row first
      colours[to] = rgba[from + 2]!;
      colours[to + 1] = rgba[from + 1]!;
      colours[to + 2] = rgba[from]!;
      colours[to + 3] = rgba[from + 3]!;
    }
  }
  const image = Buffer.concat([header, colours, Buffer.alloc(maskRow * size)]);
  const dir = Buffer.alloc(22);
  dir.writeUInt16LE(1, 2); // an icon
  dir.writeUInt16LE(1, 4); // one image
  dir[6] = size;
  dir[7] = size;
  dir.writeUInt16LE(1, 10);
  dir.writeUInt16LE(32, 12);
  dir.writeUInt32LE(image.length, 14);
  dir.writeUInt32LE(22, 18);
  return Buffer.concat([dir, image]);
}

/** Runs csc.exe; resolves when it is done, rejects with its first line of output when it fails. */
function runCsc(path: string, args: string[]): Promise<void> {
  return new Promise((done, fail) => {
    execFile(path, args, { windowsHide: true, timeout: 120_000 }, (error, stdout) => {
      if (!error) return done();
      const line = String(stdout).split(/\r?\n/).find((each) => /error/i.test(each)) ?? error.message.split("\n")[0];
      fail(new Error(line));
    });
  });
}

/** The tray's source, as a short hash: its program's name, and what a failed compile is remembered by. */
export function traySourceHash(): string {
  return createHash("sha256").update(readFileSync(TRAY_SOURCE)).digest("hex").slice(0, 10);
}

const ICO = "scopesoup.ico";

/**
 * Compiles the tray into `dir` when this version of its source is not there yet; its program and icon, or why not. It
 * compiles to a temporary name and renames the result, so a half-written program is never run.
 */
export async function prepareTray(dir: string, csc: string, compile: (csc: string, args: string[]) => Promise<void> = runCsc): Promise<{ exe: string; ico: string } | { why: string }> {
  const exe = join(dir, `ScopeSoupTray-${traySourceHash()}.exe`);
  const ico = join(dir, ICO);
  const temp = `${exe}.${process.pid}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    if (!existsSync(ico)) writeFileSync(ico, icoOf(48));
    if (!existsSync(exe)) {
      await compile(csc, ["/nologo", "/target:winexe", "/optimize+", `/out:${temp}`, "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll", TRAY_SOURCE]);
      if (!existsSync(temp)) return { why: `csc.exe made no ${temp}` };
      renameSync(temp, exe);
    }
    return { exe, ico };
  } catch (error) {
    return { why: `compiling the tray failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}` };
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Why there can be no tray here, or null. */
export function trayUnavailable(home: string | null, env: Record<string, string | undefined>, platform: NodeJS.Platform): string | null {
  if (env.SCOPESOUP_TRAY === "off") return "SCOPESOUP_TRAY=off";
  if (!isWindows(platform)) return "the tray icon is made on Windows only";
  if (!home) return "the tray icon needs an installed Scope Soup (a development checkout has no home)";
  if (!cscPath(env, platform)) return "there is no csc.exe of .NET Framework 4.x";
  return null;
}

export const trayDir = (home: string): string => join(home, "tray");

/** Deletes what `prepareTray` wrote into `dir` (every version's program, the icon), and the folder when nothing else is in it. */
export function removeTray(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) if (name === ICO || /^ScopeSoupTray-.*\.(exe|tmp)$/.test(name)) rmSync(join(dir, name), { force: true, maxRetries: 10, retryDelay: 200 });
  if (readdirSync(dir).length === 0) rmdirSync(dir);
}

/**
 * Starts the tray for the app at `url`; a handle that ends it (resolving once it has ended) and `ended`, which resolves when it
 * has ended for any reason (also on its own, or when it could not be started); or why there is none. Spawn failures go to `log`.
 */
export async function startTray(url: string, home: string | null, env: Record<string, string | undefined>, platform: NodeJS.Platform, log: (line: string) => void = console.log): Promise<{ stop(): Promise<void>; ended: Promise<void> } | { why: string }> {
  const why = trayUnavailable(home, env, platform);
  if (why || !home) return { why: why ?? "no home" };
  const ready = await prepareTray(trayDir(home), cscPath(env, platform)!);
  if ("why" in ready) return ready;
  const child = spawn(ready.exe, [url, ready.ico, String(process.pid)], { stdio: "ignore", windowsHide: false });
  const ended = new Promise<void>((done) => {
    child.on("exit", () => done());
    child.on("error", (error) => {
      log(`The tray icon did not start: ${error.message}.`);
      done();
    });
  });
  return {
    ended,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) child.kill();
      await ended;
    },
  };
}

export interface TrayKeeperDeps {
  /** Whether the person wants the tray (the setting, where it can be had). */
  wanted(): boolean;
  start(): Promise<{ stop(): Promise<void>; ended: Promise<void> } | { why: string }>;
  /** Deletes the compiled tray (turned off). */
  remove(): void;
  /** What a failed start is remembered by: the source's hash. */
  key(): string;
  log(line: string): void;
}

/** How often a tray that ends on its own is started again before the keeper waits for the setting or the source to change. */
export const TRAY_RESTARTS = 3;

/**
 * Keeps the tray as the setting wants it, on each `apply` (the app calls it every few seconds). A start that fails (no
 * compile, no spawn) is not tried again until the setting is turned off and on or the source changes, so csc.exe is not run
 * over and over; a tray that ends on its own is started again at most `TRAY_RESTARTS` times. Turned off: ended and deleted.
 */
export function createTrayKeeper(deps: TrayKeeperDeps): { apply(): Promise<void>; stop(): Promise<void>; running(): boolean; problem(): string | null; retry(): void } {
  let tray: { stop(): Promise<void>; ended: Promise<void> } | null = null;
  let busy = false;
  let stopped = false;
  let failedFor: string | null = null;
  let restarts = 0;
  let said = "";
  let problem: string | null = null;
  const say = (line: string) => {
    if (line !== said) deps.log(line);
    said = line;
  };
  async function apply(): Promise<void> {
    if (busy || stopped) return;
    busy = true;
    try {
      if (!deps.wanted()) {
        failedFor = null;
        restarts = 0;
        problem = null;
        if (tray) {
          const ending = tray;
          tray = null;
          await ending.stop();
          say("The tray icon is off.");
        }
        deps.remove();
        return;
      }
      if (tray || failedFor === deps.key()) return;
      const started = await deps.start();
      if ("why" in started) {
        failedFor = deps.key();
        problem = `No tray icon: ${started.why}.`;
        say(`${problem} It is tried again when it is turned on again, or Scope Soup is upgraded.`);
        return;
      }
      if (stopped) return void (await started.stop());
      tray = started;
      problem = null;
      say("The tray icon is on.");
      void started.ended.then(() => {
        if (tray !== started) return; // ended by the keeper
        tray = null;
        restarts++;
        if (restarts >= TRAY_RESTARTS) {
          failedFor = deps.key();
          problem = `The tray icon ended on its own ${restarts} times.`;
          say(`${problem} It is tried again when it is turned on again.`);
        }
      });
    } catch (error) {
      say(`The tray icon: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      busy = false;
    }
  }
  return {
    apply,
    running: () => tray !== null,
    problem: () => problem,
    /** Turned on (again) by the person: a failed start or too many ends are tried once more. */
    retry() {
      failedFor = null;
      restarts = 0;
    },
    async stop() {
      stopped = true;
      const ending = tray;
      tray = null;
      await ending?.stop();
    },
  };
}
