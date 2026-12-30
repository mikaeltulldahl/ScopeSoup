// What the board shows of sharing the meta ref with the remote: kept in memory by main.ts, updated after each round (once a minute).
// One small value is stored (#347): the first failed round since the last good one, so a restart keeps "since".

import type { ShareState } from "../core/snapshot.ts";
import type { SharingReport } from "../hosts/metaBranch/writer.ts";
import { ACTOR } from "../orchestrator/context.ts";
import type { Store } from "../store/store.ts";

/** The stored value: the first round that failed since the last good one; empty while sharing works. */
export const UNSHARED_KEY = "share.unshared_since";

/**
 * The state after one round, and the stored value changed with an event when it starts or ends. Singleplayer or no remote (`local`)
 * gives none. A failure keeps "since": the stored value, else now. Not the last good round: a laptop that slept all night would show
 * the notice at once on waking before its network is up.
 */
export function recordShare(store: Store, report: Pick<SharingReport, "state" | "problem" | "waiting">, at: string, machine: string): ShareState | undefined {
  const stored = store.getValue(UNSHARED_KEY) || undefined;
  const failed = report.state !== "local" && (report.problem !== undefined || report.state === "pending");
  if (!failed) {
    if (stored) {
      store.tx(() => {
        store.setValue(UNSHARED_KEY, "");
        store.appendEvent({ kind: "share.recovered", subject: "machine", actor: ACTOR, data: { reason: report.state === "local" ? `${machine} no longer shares its state (singleplayer or no remote).` : `${machine} shared its state with the remote again (not shared since ${stored}).` } }, at);
      });
    }
    return report.state === "local" ? undefined : { machine, lastOkAt: at };
  }
  const reason = report.problem ?? "the remote did not take everything";
  const since = stored ?? at;
  if (!stored) {
    store.tx(() => {
      store.setValue(UNSHARED_KEY, since);
      store.appendEvent({ kind: "share.failing", subject: "machine", actor: ACTOR, data: { reason: `${machine} could not share its state with the remote: ${reason}` } }, at);
    });
  }
  return { machine, failed: { since, reason, waiting: report.waiting } };
}

/**
 * What a round that has not come back within `ms` is to a person who waits for it: not shared now. The round's own result replaces it.
 * Null when another round went well meanwhile (this one waited behind it): the remote answers.
 */
export function lateShare(remote: string, ms: number, before: ShareState | undefined, at: string): Pick<SharingReport, "state" | "problem" | "waiting"> | null {
  if (before?.lastOkAt && Date.parse(before.lastOkAt) >= Date.parse(at) - ms) return null;
  return { state: "pending", problem: `${remote} has not answered for ${Math.round(ms / 1000)} seconds`, waiting: before?.failed?.waiting ?? 0 };
}
