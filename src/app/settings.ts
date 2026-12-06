// The app's own settings on this computer (decision 174), in `app.json` in Scope Soup's home: whether it shows a tray icon.
// The app's menu and `scopesoup shortcut --tray` write it; the app reads it again every few seconds.

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface AppSettings {
  /** The tray icon (Windows): off unless the person turned it on. */
  tray: boolean;
}

export const appSettingsPath = (home: string): string => join(home, "app.json");

/** The settings; the defaults when the file is not there or cannot be read. */
export function readAppSettings(home: string): AppSettings {
  try {
    const raw = JSON.parse(readFileSync(appSettingsPath(home), "utf8")) as { tray?: unknown };
    return { tray: raw.tray === true };
  } catch {
    return { tray: false };
  }
}

export function writeAppSettings(home: string, change: Partial<AppSettings>): AppSettings {
  const next = { ...readAppSettings(home), ...change };
  const path = appSettingsPath(home);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(next, null, 2) + "\n");
  renameSync(temp, path);
  return next;
}
