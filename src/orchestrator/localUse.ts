// The agent CLIs' own logs of this machine's sessions (decision 228), read in the background for the split of the windows: every
// `REFRESH_MS` each provider's log reads what was added, and the split (`windowSplit`) takes the index of the last read. Until the
// first read is done, or with no log to read, there is none, and a rise is split by run time as before.

import { localTokens } from "../core/localTokens.ts";
import type { LocalRequest, LocalTokens } from "../core/localTokens.ts";
import type { Env, LocalLog } from "./agent.ts";
import { HISTORY_MS } from "./machineStore.ts";
import { allProviders } from "./providers/index.ts";

/** How often the logs are read again. */
export const REFRESH_MS = 30_000;

let logs: readonly LocalLog[] = [];
let read: LocalTokens | undefined;
/** The requests the index was built from, per log: an index is built again only when one of them changed. */
let built: { from: readonly (readonly LocalRequest[])[]; index: LocalTokens } | undefined;

/** The logs the split reads from now on (none: a test's default, and the old split). */
export function useLocalLogs(next: readonly LocalLog[]): void {
  logs = next;
  read = undefined;
  built = undefined;
}

/**
 * Reads what the logs added, for the span the projects' histories cover (`HISTORY_MS`, decision 215) before `now`; the index then
 * covers that span up to `now`. A log that cannot be read is left out; with none, there is no index. `running`: the agent session
 * ids of this project's sessions running now (`LocalLog.refresh`).
 */
export async function refreshLocalLogs(now: number, running: ReadonlySet<string> = new Set()): Promise<void> {
  const since = now - HISTORY_MS;
  const current = logs;
  const readable = await Promise.all(current.map((log) => log.refresh(since, running).catch(() => false)));
  if (current !== logs) return;
  if (!readable.some(Boolean)) {
    read = undefined;
    built = undefined;
    return;
  }
  const from = current.filter((_, index) => readable[index]).map((log) => log.requests());
  const same = built !== undefined && built.from.length === from.length && built.from.every((requests, index) => requests === from[index]);
  if (!same) built = { from, index: localTokens(from.flat(), { from: since, to: now }) };
  read = { ...built!.index, from: since, to: now };
}

/** The index of the last read, or undefined. */
export function localTokensNow(): LocalTokens | undefined {
  return read;
}

/** Reads every provider's log on this machine now and every `REFRESH_MS` (main.ts); `running` names this project's running sessions. */
export function watchLocalLogs(env: Env, running: () => ReadonlySet<string>): void {
  useLocalLogs(allProviders().flatMap((provider) => (provider.localLog ? [provider.localLog(env)] : [])));
  const run = () => void refreshLocalLogs(Date.now(), running()).catch(() => undefined);
  run();
  setInterval(run, REFRESH_MS).unref();
}
