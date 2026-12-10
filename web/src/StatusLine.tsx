// The status line: runners, the account's usage windows, the last sync. The lanes and the Merge queue page say what the queue does.

import { unsharedWords } from "../../src/core/status.ts";
import type { BoardView, StatusLine as Status } from "./api.ts";
import { useLive, useNow } from "./api.ts";
import { ago, clockTime, percent } from "./format.ts";

/** Without a good sharing round for this long, the status line says the shared state may be old. */
const STALE_SHARE_MS = 5 * 60_000;

/** This machine's state has not been shared with the remote for 30 minutes (decision 160): one notice for the machine, on its own board. */
export function UnsharedNotice({ notice }: { notice: NonNullable<BoardView["unshared"]> }) {
  const now = useNow();
  return (
    <p class="notice notice-bad" role="status">
      {unsharedWords(notice, `${clockTime(notice.since, now)} (${ago(notice.since, now)})`)}
    </p>
  );
}

function Meter({ value }: { value: number }) {
  const level = value >= 0.9 ? "high" : value >= 0.75 ? "mid" : "low";
  return (
    <span class={`meter meter-${level}`} aria-hidden="true">
      <span style={{ width: `${Math.min(100, Math.round(value * 100))}%` }} />
    </span>
  );
}

/** `unshared`: the board shows the notice for this machine's unshared state (decision 160), so the status line does not say it too. */
/** `rewind`: the Overview can be rewound (Items on the meta branch, #454): a button at the line's end puts it in the past. */
export function StatusLine({ status, unshared, rewind }: { status: Status; unshared?: boolean; rewind?: boolean }) {
  const now = useNow();
  const live = useLive();
  const { runners, usage, sync } = status;
  // Quiet while the last round shared everything within the last few minutes.
  const stale = status.share ? !status.share.failed && (!status.share.lastOkAt || now - Date.parse(status.share.lastOkAt) > STALE_SHARE_MS) : false;
  const share = !unshared && status.share && (status.share.failed || stale) ? status.share : null;
  return (
    <section class="status" aria-label="Status">
      {/* The host's CI runners, as the sync reads them: with none known (a check that runs on this machine) there is nothing to say. */}
      {runners.total > 0 && <div class="status-group">
        <span class="status-name">Runners</span>
        {runners.list.map((runner) => (
          <span class="status-item" key={runner.id}>
            <span class={`dot ${runner.online ? (runner.busy ? "dot-busy" : "dot-ok") : "dot-off"}`} aria-hidden="true" />
            <b>{runner.name}</b> <span class="num">{runner.words}</span>
          </span>
        ))}
      </div>}
      <div class="status-group">
        <span class="status-name" title="The account's usage windows: all use on it, not only this project's">Account usage</span>
        {!usage && <span class="muted">not reported yet</span>}
        {usage?.windows.map((window) => (
          <span class="status-item" key={window.kind}>
            <b>{window.label}</b>{" "}
            {window.utilization === undefined ? (
              <span class="muted">unknown</span>
            ) : (
              <>
                <Meter value={window.utilization} />
                <span class="num">{percent(window.utilization)}</span>
              </>
            )}{" "}
            {/* A reset that has passed is not told: the next one is not known until the next reading. */}
            {!window.reset && <span class="muted num">resets {clockTime(window.resetsAt, now)}</span>}
            {window.forecast && <span class={`num ${window.forecast.outcome === "used_up" ? "" : "muted"}`}> · {window.forecast.words}</span>}
          </span>
        ))}
        {usage?.status === "rejected" && <span class="tag tag-blocked">limit reached</span>}
      </div>
      <div class="status-group">
        <span class="status-name">Sync</span>
        <span class="status-item">
          <span class={`dot ${sync.error ? "dot-bad" : live ? "dot-ok" : "dot-off"}`} aria-hidden="true" />
          <span class="num">{sync.lastAt ? ago(sync.lastAt, now) : "never"}</span>
          {!live && <span class="muted"> · reconnecting</span>}
        </span>
      </div>
      {share && (
        <div class="status-group">
          <span class="status-name">Shared state</span>
          <span class="status-item">
            <span class="dot dot-bad" aria-hidden="true" />
            <span>
              {share.failed
                ? `Not shared with the remote since ${clockTime(share.failed.since, now)} (${ago(share.failed.since, now)}): ${share.failed.reason}${share.failed.waiting > 0 ? ` · ${share.failed.waiting === 1 ? "1 write waits" : `${share.failed.waiting} writes wait`} to be shared` : ""}`
                : `Last shared with the remote ${ago(share.lastOkAt, now)}: what you see may be old`}
            </span>
          </span>
        </div>
      )}
      {rewind && (
        <a class="button status-rewind" href="#/replay" title="Rewind: the board as it was, one change at a time" aria-label="Rewind">
          {/* A clock with an arrow turning back around it. */}
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3 12a9 9 0 1 0 2.64-6.36L3 8.3" />
            <path d="M3 3.5v4.8h4.8" />
            <path d="M12 7.5V12l3 2" />
          </svg>
          Rewind
        </a>
      )}
      {status.idle && <p class="status-idle muted">{status.idle}</p>}
      {status.alerts.length > 0 && (
        <ul class="alerts">
          {status.alerts.map((alert) => (
            <li key={alert}>{alert}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
