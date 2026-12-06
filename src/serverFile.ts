// Where a running project's server listens, for the commands that look for it (offboarding's guard, the item commands): its
// port is one the system picks (decision 174), so the server writes `scopesoup.server.json` in its data folder when it listens
// and deletes it when it stops. A file whose process is gone, whose address refuses, or that is older than this boot of the
// computer is as if it were not there; only a loopback address is taken from it. A server starting claims its data folder
// first with `scopesoup.server.lock` (`claimDataDir`), so two servers never run on one data folder.

import { linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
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

/** When this computer started, in milliseconds since 1970: a file written before it was left by a process of an earlier boot. */
export function bootTime(now: number = Date.now(), upSeconds: number = uptime()): number {
  return now - upSeconds * 1000;
}

/** When a file was last written, or null when it is not there. */
function writtenAt(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** The server running for the data folder `dataDir`, or null: its process lives, and its file is of this boot. */
export function runningServer(dataDir: string, alive: (pid: number) => boolean = isAlive, bootAt: number = bootTime()): { pid: number; url: string } | null {
  try {
    const path = join(dataDir, SERVER_FILE);
    const raw = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; url?: unknown };
    if (typeof raw.pid !== "number" || typeof raw.url !== "string" || !/^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):\d{1,5}$/.test(raw.url)) return null;
    if ((writtenAt(path) ?? 0) < bootAt) return null;
    return alive(raw.pid) ? { pid: raw.pid, url: raw.url } : null;
  } catch {
    return null;
  }
}

/** What the checks below may be given in place of the real process table, network, clock and boot time (tests). */
export interface Probe {
  alive?: (pid: number) => boolean;
  fetchImpl?: typeof fetch;
  /** How long to wait for `/api/health`. */
  timeoutMs?: number;
  now?: number;
  bootAt?: number;
}

/**
 * The server running for `dataDir` that answers on its address, or null. Stale when its process is gone, its file is older
 * than this boot, its address refuses the connection, or another server answers there (its `/api/health` names another
 * process id); an address slow to answer within `timeoutMs` is a live server, busy.
 */
export async function answeringServer(dataDir: string, probe: Probe = {}): Promise<{ pid: number; url: string } | null> {
  const running = runningServer(dataDir, probe.alive ?? isAlive, probe.bootAt ?? bootTime(probe.now));
  if (!running) return null;
  try {
    const response = await (probe.fetchImpl ?? fetch)(`${running.url}/api/health`, { signal: AbortSignal.timeout(probe.timeoutMs ?? 3000) });
    const body = (await response.json().catch(() => null)) as { ok?: unknown; pid?: unknown } | null;
    if (!response.ok || body?.ok !== true) return null;
    return typeof body.pid === "number" && body.pid !== running.pid ? null : running;
  } catch (error) {
    return refused(error) ? null : running;
  }
}

/** Whether a failed fetch was a refused connection (nothing listens there), not a timeout. */
function refused(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown; errors?: { code?: unknown }[] } } | null)?.cause;
  const codes = [cause?.code, ...(cause?.errors ?? []).map((each) => each.code)]; // localhost tries more than one address
  return codes.some((code) => code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EADDRNOTAVAIL");
}

export const LOCK_FILE = "scopesoup.server.lock";

/** How long a lock with no server file is taken for a server still starting. */
export const STARTING_MS = 10 * 60_000;

/**
 * The process holding `dataDir`'s lock, or null when the lock is not there or stale. Stale: older than this boot, its
 * process gone, its process named in `scopesoup.server.json` but not answering there as that process, or with no such file
 * for longer than a start takes (`STARTING_MS`). A live holder without a server file is still starting.
 */
export async function lockHolder(dataDir: string, probe: Probe = {}): Promise<{ pid: number; since: number } | null> {
  const lock = join(dataDir, LOCK_FILE);
  const since = writtenAt(lock);
  const pid = lockPid(lock);
  if (since === null || pid === null) return null;
  const now = probe.now ?? Date.now();
  if (since < (probe.bootAt ?? bootTime(now))) return null;
  if (!(probe.alive ?? isAlive)(pid)) return null;
  if (runningServer(dataDir, () => true, -Infinity)?.pid === pid) return (await answeringServer(dataDir, probe))?.pid === pid ? { pid, since } : null;
  return now - since <= STARTING_MS ? { pid, since } : null;
}

/**
 * Claims `dataDir` for this server, or says why another has it: a server that answers there (its `scopesoup.server.json`),
 * or a live holder of `scopesoup.server.lock` (`lockHolder`). The lock is made with `wx`, so two starting at once cannot both
 * have it; a stale one is renamed to a name of this process's before it is deleted, so of two starters that both found it
 * stale only one takes it away. `release` deletes the lock when it is still this process's.
 */
export async function claimDataDir(dataDir: string, pid: number = process.pid, probe: Probe = {}): Promise<{ release(): void } | { refused: string }> {
  const stop = "Open that address, or the app with `scopesoup open` if the app runs it; to run it here instead, stop that one first (`scopesoup stop` for the app, Ctrl-C in its terminal). Nothing was started.";
  const running = await answeringServer(dataDir, probe);
  if (running && running.pid !== pid) return { refused: `Scope Soup already runs for this project: process ${running.pid} serves its data folder ${dataDir} on ${running.url} (from ${join(dataDir, SERVER_FILE)}). ${stop}` };
  const lock = join(dataDir, LOCK_FILE);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(lock, `${pid}\n`, { flag: "wx" });
      return { release: () => void (lockPid(lock) === pid && rmSync(lock, { force: true })) };
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") return { release: () => undefined }; // no lock to be had here: start without it
    }
    const judged = { pid: lockPid(lock), at: writtenAt(lock) };
    const holder = await lockHolder(dataDir, probe);
    if (holder && holder.pid !== pid) return { refused: `Scope Soup is already starting or running for this project: process ${holder.pid} holds its data folder ${dataDir} (${lock}). ${stop}` };
    // Stale: renamed away first, so of two starters that found it stale only one takes it away.
    const aside = `${lock}.${pid}.${Date.now()}.stale`;
    try {
      renameSync(lock, aside);
    } catch {
      continue; // another starter took it away first
    }
    if (lockPid(aside) !== judged.pid || writtenAt(aside) !== judged.at) {
      // Not the lock that was judged: another starter's, made since. It goes back (unless yet another is there by now).
      try {
        linkSync(aside, lock);
      } catch {
        // a lock is there again: the next round judges it
      }
    }
    rmSync(aside, { force: true });
  }
  return { refused: `Other Scope Soup processes keep taking ${lock}. Nothing was started.` };
}

function lockPid(lock: string): number | null {
  try {
    const pid = Number(readFileSync(lock, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}
