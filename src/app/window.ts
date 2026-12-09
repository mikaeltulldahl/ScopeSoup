// Opening Scope Soup's window (decision 174): the installed app's own window when Chrome or Edge installed it, else a tab of
// the default browser. An installed web app has a shortcut in the person's Start menu that the browser made (Chrome:
// "Chrome Apps\Scope Soup.lnk"; Edge: "Scope Soup.lnk"), whose target is the browser's proxy with `--app-id=...`; starting
// that shortcut opens the app's window. The page then shows the tab the app was asked for (`/app/api/status`, `shown`).

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withoutTokens } from "../config/tokens.ts";

/** The installed app's name, as the manifest (src/app/server.ts) gives it and the browser names its shortcut. */
export const APP_NAME = "Scope Soup";

/** Where a browser puts the shortcut of an installed web app named `name`, in the order they are tried. */
export function appShortcutCandidates(env: Record<string, string | undefined>, platform: NodeJS.Platform, name: string = APP_NAME): string[] {
  if (platform !== "win32" || !env.APPDATA) return [];
  const programs = join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs");
  return [join(programs, "Chrome Apps", `${name}.lnk`), join(programs, `${name}.lnk`), join(programs, "Edge Apps", `${name}.lnk`)];
}

/** Whether a .lnk file's bytes start a browser's installed app: its arguments hold `--app-id=` (UTF-16 or ASCII). */
export function isInstalledAppLink(bytes: Buffer): boolean {
  const marker = "--app-id=";
  return bytes.includes(Buffer.from(marker, "utf16le")) || bytes.includes(Buffer.from(marker, "latin1"));
}

/** The installed app's shortcut, or null when Scope Soup is not installed as an app. */
export function installedAppShortcut(env: Record<string, string | undefined>, platform: NodeJS.Platform, read: (path: string) => Buffer | null = readIfThere): string | null {
  for (const path of appShortcutCandidates(env, platform)) {
    const bytes = read(path);
    if (bytes && isInstalledAppLink(bytes)) return path;
  }
  return null;
}

function readIfThere(path: string): Buffer | null {
  try {
    return existsSync(path) ? readFileSync(path) : null;
  } catch {
    return null;
  }
}

/** Opens Scope Soup at `url`: the installed app's window, else the default browser. Says which. */
export function openWindow(url: string, env: Record<string, string | undefined>, platform: NodeJS.Platform, run: (command: string, args: string[]) => void = detached): "app" | "browser" {
  const shortcut = installedAppShortcut(env, platform);
  if (shortcut) {
    run("cmd.exe", ["/d", "/c", "start", "", shortcut]);
    return "app";
  }
  if (platform === "win32") run("cmd.exe", ["/d", "/c", "start", "", url]);
  else run(platform === "darwin" ? "open" : "xdg-open", [url]);
  return "browser";
}

function detached(command: string, args: string[]): void {
  const child = spawn(command, args, { detached: true, windowsHide: true, stdio: "ignore", env: withoutTokens(process.env) });
  child.on("error", () => undefined);
  child.unref();
}
