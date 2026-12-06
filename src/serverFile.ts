// Where a running project's server listens, for the commands that look for it (offboarding's guard, the item commands): its
// port is one the system picks (decision 174), so the server writes `scopesoup.server.json` in its data folder when it listens
// and deletes it when it stops. A file whose process is gone, or whose address refuses, is as if it were not there; only a
// loopback address is taken from it.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isAlive } from "./upgrade/home.ts";

export const SERVER_FILE = "scopesoup.server.json";

export function writeServerFile(dataDir: string, url: string, pid: number = process.pid): void {
  try {
    writeFileSync(join(dataDir, SERVER_FILE), JSON.stringify({ pid, url }) + "\n");
  } catch {
    // Only a help for the commands: without it they find no server and work without one.
  }
}

/** Deletes the file when it is this process's. */
export function removeServerFile(dataDir: string, pid: number = process.pid): void {
  if (runningServer(dataDir, () => true)?.pid === pid) rmSync(join(dataDir, SERVER_FILE), { force: true });
}

/** The server running for the data folder `dataDir`, or null. */
export function runningServer(dataDir: string, alive: (pid: number) => boolean = isAlive): { pid: number; url: string } | null {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, SERVER_FILE), "utf8")) as { pid?: unknown; url?: unknown };
    if (typeof raw.pid !== "number" || typeof raw.url !== "string" || !/^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):\d{1,5}$/.test(raw.url)) return null;
    return alive(raw.pid) ? { pid: raw.pid, url: raw.url } : null;
  } catch {
    return null;
  }
}

/**
 * The server running for `dataDir` that also answers on its address (`/api/health`, within 3 seconds), or null: a file whose
 * process id lives on in an unrelated process is stale once its address refuses.
 */
export async function answeringServer(dataDir: string, alive: (pid: number) => boolean = isAlive, fetchImpl: typeof fetch = fetch): Promise<{ pid: number; url: string } | null> {
  const running = runningServer(dataDir, alive);
  if (!running) return null;
  try {
    const response = await fetchImpl(`${running.url}/api/health`, { signal: AbortSignal.timeout(3000) });
    const body = (await response.json().catch(() => null)) as { ok?: unknown } | null;
    return response.ok && body?.ok === true ? running : null;
  } catch {
    return null;
  }
}

/** Why a second server must not start on `dataDir`, or null when none answers there. */
export async function alreadyRunning(dataDir: string, alive: (pid: number) => boolean = isAlive, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const running = await answeringServer(dataDir, alive, fetchImpl);
  if (!running) return null;
  return `Scope Soup already runs for this project: process ${running.pid} serves its data folder ${dataDir} on ${running.url} (from ${join(dataDir, SERVER_FILE)}). Open that address, or the app with \`scopesoup open\` if the app runs it; to run it here instead, stop that one first (\`scopesoup stop\` for the app, Ctrl-C in its terminal). Nothing was started.`;
}
