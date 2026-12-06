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
 * The server running for `dataDir` that answers on its address, or null. Stale only when its process is gone, its address
 * refuses the connection, or another server answers there (its `/api/health` names another process id); an address slow to
 * answer within `timeoutMs` is a live server, busy.
 */
export async function answeringServer(dataDir: string, alive: (pid: number) => boolean = isAlive, fetchImpl: typeof fetch = fetch, timeoutMs = 3000): Promise<{ pid: number; url: string } | null> {
  const running = runningServer(dataDir, alive);
  if (!running) return null;
  try {
    const response = await fetchImpl(`${running.url}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await response.json().catch(() => null)) as { ok?: unknown; pid?: unknown } | null;
    if (!response.ok || body?.ok !== true) return null;
    return typeof body.pid === "number" && body.pid !== running.pid ? null : running;
  } catch (error) {
    return refused(error) ? null : running;
  }
}

/** Whether a failed fetch was a refused connection (nothing listens there), not a timeout. */
function refused(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return cause?.code === "ECONNREFUSED" || cause?.code === "ECONNRESET" || cause?.code === "EADDRNOTAVAIL";
}

export const LOCK_FILE = "scopesoup.server.lock";

/**
 * Claims `dataDir` for this server, or says why another has it: a server that answers there (its `scopesoup.server.json`),
 * or a live process holding `scopesoup.server.lock` (made with `wx`, so two starting at once cannot both have it). A lock
 * whose process is gone is stale and taken over. `release` deletes the lock when it is still this process's.
 */
export async function claimDataDir(dataDir: string, pid: number = process.pid, alive: (pid: number) => boolean = isAlive, fetchImpl: typeof fetch = fetch): Promise<{ release(): void } | { refused: string }> {
  const stop = "Open that address, or the app with `scopesoup open` if the app runs it; to run it here instead, stop that one first (`scopesoup stop` for the app, Ctrl-C in its terminal). Nothing was started.";
  const running = await answeringServer(dataDir, alive, fetchImpl);
  if (running) return { refused: `Scope Soup already runs for this project: process ${running.pid} serves its data folder ${dataDir} on ${running.url} (from ${join(dataDir, SERVER_FILE)}). ${stop}` };
  const lock = join(dataDir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lock, `${pid}\n`, { flag: "wx" });
      return { release: () => void (lockHolder(lock) === pid && rmSync(lock, { force: true })) };
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") return { release: () => undefined }; // no lock to be had here: start without it
      const holder = lockHolder(lock);
      if (holder !== null && holder !== pid && alive(holder)) return { refused: `Scope Soup is already starting or running for this project: process ${holder} holds its data folder ${dataDir} (${lock}). ${stop}` };
      rmSync(lock, { force: true });
    }
  }
  return { refused: `Another Scope Soup took ${lock} at the same moment. Nothing was started.` };
}

function lockHolder(lock: string): number | null {
  try {
    const pid = Number(readFileSync(lock, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}
