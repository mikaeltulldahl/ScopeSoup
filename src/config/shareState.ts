// What the board shows of sharing the meta ref with the remote: kept in memory by main.ts, updated after each round (once a minute).
// One small value is stored (decision 160): since when this machine's state has not been shared, so a restart keeps "since".

import type { ShareState } from "../core/snapshot.ts";
import type { SharingReport } from "../hosts/metaBranch/writer.ts";
import type { Store } from "../store/store.ts";

/** The stored value: the time this machine last shared its state before the rounds began to fail, or the first failure; empty while sharing works. */
export const UNSHARED_KEY = "share.unshared_since";

/**
 * The state after one round, and the stored value changed with an event when it starts or ends. Singleplayer or no remote (`local`)
 * gives none. A failure keeps "since": the stored value, else the last good round, else now.
 */
export function recordShare(store: Store, previous: ShareState | undefined, report: SharingReport, at: string, machine: string): ShareState | undefined {
  const stored = store.getValue(UNSHARED_KEY) || undefined;
  const failed = report.state !== "local" && (report.problem !== undefined || report.state === "pending");
  if (!failed) {
    if (stored) {
      store.tx(() => {
        store.setValue(UNSHARED_KEY, "");
        store.appendEvent({ kind: "share.recovered", subject: "machine", actor: "scopesoup", data: { reason: report.state === "local" ? `${machine} no longer shares its state (singleplayer or no remote).` : `${machine} shared its state with the remote again (not shared since ${stored}).` } }, at);
      });
    }
    return report.state === "local" ? undefined : { machine, lastOkAt: at };
  }
  const reason = report.problem ?? "the remote did not take everything";
  const since = stored ?? previous?.lastOkAt ?? at;
  if (!stored) {
    store.tx(() => {
      store.setValue(UNSHARED_KEY, since);
      store.appendEvent({ kind: "share.failing", subject: "machine", actor: "scopesoup", data: { reason: `${machine} could not share its state with the remote: ${reason}` } }, at);
    });
  }
  return { machine, failed: { since, reason, waiting: report.waiting } };
}
